// OWNER: PROMPT 7 (Корзина и заказы) — реализация. Сигнатура фабрики/портов заморожена.
//
// CartService — корзина из нескольких позиций (TZ §9). Цены берутся ТОЛЬКО из 1С
// (InventoryProvider.getStock), НЕ из аргументов модели. Хранение — orders/order_items в
// статусе draft. buildOrderSummary сверяет цены с 1С и формирует текст сводки для менеджера.

import type { SupabaseClient } from '@supabase/supabase-js';
import type { Logger } from '../config/logger.js';
import type {
  AddItemInput,
  Cart,
  CartItem,
  CartService,
  InventoryProvider,
  IsoDateString,
  OrderSummary,
  Tenge,
  UpdateItemInput,
  Uuid,
} from '../domain/index.js';

export interface CartServiceDeps {
  db: SupabaseClient;
  /** Источник цен/наличия и сверки параметров (1С). */
  inventory: InventoryProvider;
  logger: Logger;
}

/**
 * Товара нет в наличии (1С): в корзину не кладём (B6). Слой инструмента cart_add превращает
 * это в {error} модели — агент предлагает аналог из той же категории (find_analog).
 */
export class ItemUnavailableError extends Error {
  constructor(public readonly productRef: string) {
    super(`cart: товар ${productRef} недоступен (нет в наличии) — не добавлен в корзину`);
    this.name = 'ItemUnavailableError';
  }
}

const ORDERS_TABLE = 'orders';
const ORDER_ITEMS_TABLE = 'order_items';
const CONVERSATIONS_TABLE = 'conversations';

interface OrderRow {
  id: Uuid;
  conversation_id: Uuid;
  client_id: Uuid;
  status: 'draft' | 'handed_off';
  total: Tenge;
  created_at: IsoDateString;
}

interface OrderItemRow {
  id: Uuid;
  order_id: Uuid;
  product_ref: string;
  name: string;
  qty: number;
  params_json: Record<string, unknown> | null;
  price: Tenge;
}

interface DbResult<T> {
  data: T;
  /** code — SQLSTATE Postgres (например, '23505' — нарушение UNIQUE). */
  error: { message: string; code?: string } | null;
}

/** SQLSTATE нарушения уникальности (дубль draft-заказа на диалог). */
const UNIQUE_VIOLATION = '23505';

async function runQuery<T>(query: PromiseLike<unknown>): Promise<DbResult<T>> {
  return (await query) as DbResult<T>;
}

function mapItem(row: OrderItemRow): CartItem {
  return {
    productRef: row.product_ref,
    name: row.name,
    qty: row.qty,
    params: row.params_json ?? undefined,
    price: row.price,
  };
}

function computeTotal(items: { qty: number; price: Tenge }[]): Tenge {
  return items.reduce((sum, item) => sum + item.qty * item.price, 0);
}

/**
 * Человекочитаемая сводка заказа для консультанта (TZ §9). Цены/сумма НЕ показываются (бот цену не
 * называет; решение владельца 2026-06-22) — только состав, количество и пометка отсутствия по 1С.
 * unavailable — артикулы, которых нет в наличии по 1С на момент сверки.
 */
function buildSummaryText(items: CartItem[], unavailable: ReadonlySet<string>): string {
  const lines = ['🛒 Заказ из диалога с клиентом:'];
  for (const item of items) {
    let line = `• ${item.name} ×${item.qty}`;
    if (item.params && Object.keys(item.params).length > 0) {
      const params = Object.entries(item.params)
        .map(([key, value]) => `${key}: ${String(value)}`)
        .join(', ');
      line += ` (${params})`;
    }
    if (unavailable.has(item.productRef)) {
      line += ' ⚠️ нет в наличии (требует уточнения)';
    }
    lines.push(line);
  }
  return lines.join('\n');
}

export function createCartService(deps: CartServiceDeps): CartService {
  const log = deps.logger.child({ service: 'cart' });
  const db = deps.db;

  // Per-conversation мьютекс на создание черновика. getOrCreateDraft — это check-then-act
  // (findDraft → insert), а agent.ts гоняет tool_calls одного хода модели через Promise.all:
  // два параллельных cart_add по ОДНОМУ диалогу оба бы прочитали null и оба вставили draft →
  // два черновика, findDraft вернёт лишь новейший, позиции старого молча пропадут из
  // viewCart/buildOrderSummary. Сериализуем создание черновика в рамках процесса; multi-instance
  // подстрахован partial unique index orders(conversation_id) WHERE status='draft' + 23505-converge.
  const draftLocks = new Map<Uuid, Promise<OrderRow>>();

  async function loadItems(orderId: Uuid): Promise<OrderItemRow[]> {
    const { data, error } = await runQuery<OrderItemRow[]>(
      db.from(ORDER_ITEMS_TABLE).select('*').eq('order_id', orderId),
    );
    if (error) {
      throw new Error(`order_items: не удалось прочитать позиции: ${error.message}`);
    }
    return data ?? [];
  }

  async function findDraft(conversationId: Uuid): Promise<OrderRow | null> {
    const { data, error } = await runQuery<OrderRow | null>(
      db
        .from(ORDERS_TABLE)
        .select('*')
        .eq('conversation_id', conversationId)
        .eq('status', 'draft')
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle(),
    );
    if (error) {
      throw new Error(`orders: не удалось найти черновик заказа: ${error.message}`);
    }
    return data ?? null;
  }

  /** Найти существующий draft диалога или создать новый (с backstop’ом на гонку 23505). */
  async function createOrFindDraft(conversationId: Uuid): Promise<OrderRow> {
    const existing = await findDraft(conversationId);
    if (existing) return existing;

    // client_id обязателен (FK orders.client_id). У CartService нет ConversationService —
    // читаем client_id из диалога напрямую через общий db (без правки замороженного контракта).
    const { data: conv, error: convErr } = await runQuery<{ client_id: Uuid } | null>(
      db.from(CONVERSATIONS_TABLE).select('client_id').eq('id', conversationId).maybeSingle(),
    );
    if (convErr || !conv) {
      throw new Error(
        `orders: не удалось определить клиента для заказа: ${convErr?.message ?? 'диалог не найден'}`,
      );
    }

    const { data, error } = await runQuery<OrderRow | null>(
      db
        .from(ORDERS_TABLE)
        .insert({ conversation_id: conversationId, client_id: conv.client_id, status: 'draft', total: 0 })
        .select('*')
        .single(),
    );
    // Гонка между процессами (multi-instance): partial unique index orders(conversation_id)
    // WHERE status='draft' отбил параллельный insert (23505) — converge к уже созданному draft.
    if (error?.code === UNIQUE_VIOLATION) {
      log.info('orders: гонка создания черновика (23505) — converge к существующему draft', {
        conversationId,
      });
      const active = await findDraft(conversationId);
      if (active) return active;
    }
    if (error || !data) {
      throw new Error(`orders: не удалось создать черновик заказа: ${error?.message ?? 'пустой ответ'}`);
    }
    return data;
  }

  /**
   * Получить (или однократно создать) draft диалога. Сериализуем через per-conversation мьютекс:
   * параллельные addItem одного диалога (Promise.all tool_calls в agent.ts) переиспользуют один
   * и тот же промис findDraft→create — единственный черновик, без потери позиций. Захват мьютекса
   * синхронен (до первого await), иначе два параллельных вызова успели бы прочитать null оба.
   */
  function getOrCreateDraft(conversationId: Uuid): Promise<OrderRow> {
    const inFlight = draftLocks.get(conversationId);
    if (inFlight) return inFlight;

    const promise = createOrFindDraft(conversationId).finally(() => {
      draftLocks.delete(conversationId);
    });
    draftLocks.set(conversationId, promise);
    return promise;
  }

  async function persistTotal(orderId: Uuid, items: OrderItemRow[]): Promise<Tenge> {
    const total = computeTotal(items);
    const { error } = await runQuery<unknown>(
      db.from(ORDERS_TABLE).update({ total }).eq('id', orderId),
    );
    if (error) {
      throw new Error(`orders: не удалось обновить сумму заказа: ${error.message}`);
    }
    return total;
  }

  function toCart(conversationId: Uuid, items: OrderItemRow[], total: Tenge): Cart {
    return { conversationId, items: items.map(mapItem), total };
  }

  /** Название позиции из 1С (опциональный getProduct), фолбэк — артикул. */
  async function resolveName(productRef: string): Promise<string> {
    if (!deps.inventory.getProduct) return productRef;
    try {
      const product = await deps.inventory.getProduct(productRef);
      return product?.name ?? productRef;
    } catch {
      return productRef;
    }
  }

  return {
    async addItem(conversationId: Uuid, input: AddItemInput): Promise<Cart> {
      log.debug('addItem', { conversationId, productRef: input.productRef, qty: input.qty });
      if (input.qty <= 0) {
        throw new Error('cart: количество для добавления должно быть положительным');
      }

      // Наличие/цена — источник правды 1С (проверяем ДО создания черновика). getStock бросает →
      // НЕ выдумываем цену. Недоступный товар в корзину НЕ кладём (B6): иначе он молча попал бы
      // в Итого без пометки. Подбор аналога делает агент (find_analog).
      const stock = await deps.inventory.getStock(input.productRef);
      if (!stock.available || stock.qty <= 0) {
        log.info('addItem: товара нет в наличии — не добавляем, нужен аналог', {
          productRef: input.productRef,
        });
        throw new ItemUnavailableError(input.productRef);
      }

      const order = await getOrCreateDraft(conversationId);
      const name = await resolveName(input.productRef);

      const items = await loadItems(order.id);
      const existing = items.find((item) => item.product_ref === input.productRef);

      if (existing) {
        const updates = {
          qty: existing.qty + input.qty,
          price: stock.price,
          params_json: input.params ?? existing.params_json,
        };
        const { error } = await runQuery<unknown>(
          db.from(ORDER_ITEMS_TABLE).update(updates).eq('id', existing.id),
        );
        if (error) {
          throw new Error(`order_items: не удалось обновить позицию: ${error.message}`);
        }
        Object.assign(existing, updates);
      } else {
        const { data, error } = await runQuery<OrderItemRow | null>(
          db
            .from(ORDER_ITEMS_TABLE)
            .insert({
              order_id: order.id,
              product_ref: input.productRef,
              name,
              qty: input.qty,
              params_json: input.params ?? null,
              price: stock.price,
            })
            .select('*')
            .single(),
        );
        if (error || !data) {
          throw new Error(`order_items: не удалось добавить позицию: ${error?.message ?? 'пустой ответ'}`);
        }
        items.push(data);
      }

      // Перечитываем позиции из БД перед расчётом суммы: при параллельных addItem одного диалога
      // (Promise.all tool_calls) локальный снимок items видит лишь свою вставку, и persistTotal по
      // нему затёр бы сумму другого вызова. Свежий снимок учитывает все позиции (B-cart total-race).
      const fresh = await loadItems(order.id);
      const total = await persistTotal(order.id, fresh);
      return toCart(conversationId, fresh, total);
    },

    async viewCart(conversationId: Uuid): Promise<Cart> {
      const order = await findDraft(conversationId);
      if (!order) return { conversationId, items: [], total: 0 };
      const items = await loadItems(order.id);
      return toCart(conversationId, items, order.total);
    },

    async updateItem(conversationId: Uuid, input: UpdateItemInput): Promise<Cart> {
      log.debug('updateItem', { conversationId, productRef: input.productRef, qty: input.qty });

      const order = await findDraft(conversationId);
      if (!order) {
        throw new Error('cart: нет активной корзины для изменения');
      }
      let items = await loadItems(order.id);
      const target = items.find((item) => item.product_ref === input.productRef);
      if (!target) {
        throw new Error(`cart: позиция ${input.productRef} не найдена в корзине`);
      }

      if (input.qty === 0) {
        // qty=0 → удалить позицию (контракт UpdateItemInput).
        const { error } = await runQuery<unknown>(
          db.from(ORDER_ITEMS_TABLE).delete().eq('id', target.id),
        );
        if (error) {
          throw new Error(`order_items: не удалось удалить позицию: ${error.message}`);
        }
        items = items.filter((item) => item.id !== target.id);
      } else {
        const updates: Partial<OrderItemRow> = {};
        if (input.qty !== undefined) updates.qty = input.qty;
        if (input.params !== undefined) updates.params_json = input.params;
        if (Object.keys(updates).length > 0) {
          const { error } = await runQuery<unknown>(
            db.from(ORDER_ITEMS_TABLE).update(updates).eq('id', target.id),
          );
          if (error) {
            throw new Error(`order_items: не удалось обновить позицию: ${error.message}`);
          }
          Object.assign(target, updates);
        }
      }

      const total = await persistTotal(order.id, items);
      return toCart(conversationId, items, total);
    },

    async buildOrderSummary(conversationId: Uuid): Promise<OrderSummary> {
      const order = await findDraft(conversationId);
      if (!order) {
        throw new Error('cart: нечего оформлять — корзины нет');
      }
      const items = await loadItems(order.id);
      if (items.length === 0) {
        throw new Error('cart: нечего оформлять — корзина пуста');
      }

      // Сверка НАЛИЧИЯ с 1С перед сводкой (TZ §9): позиция могла распродаться после добавления —
      // помечаем её, чтобы консультант видел. Цена не сверяется и не показывается (бот цену не
      // называет; точечная цена в 1С недоступна — см. onec.ts).
      const unavailable = new Set<string>();
      for (const item of items) {
        const stock = await deps.inventory.getStock(item.product_ref);
        if (!stock.available || stock.qty <= 0) {
          unavailable.add(item.product_ref);
        }
      }

      // Итого только по доступным позициям: консультант не озвучит сумму с распроданным товаром.
      const availableItems = items.filter((item) => !unavailable.has(item.product_ref));
      const total = await persistTotal(order.id, availableItems);

      // Точка передачи менеджеру — заказ переводится в handed_off (B3): findDraft (фильтр
      // status='draft') его больше не вернёт, поэтому новый заказ диалога создаст отдельный
      // draft, а вернувшийся клиент не допишет в уже переданный.
      const { error: handoffErr } = await runQuery<unknown>(
        db.from(ORDERS_TABLE).update({ status: 'handed_off' }).eq('id', order.id),
      );
      if (handoffErr) {
        throw new Error(`orders: не удалось перевести заказ в handed_off: ${handoffErr.message}`);
      }

      const cartItems = items.map(mapItem);
      return {
        orderId: order.id,
        conversationId,
        items: cartItems,
        total,
        text: buildSummaryText(cartItems, unavailable),
      };
    },
  };
}

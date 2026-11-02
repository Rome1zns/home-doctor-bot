// OWNER: PROMPT 1 (фундамент) — ЗАМОРОЖЕНО. Не менять в промтах 2–12.
//
// Порт корзины/заказа. Несколько позиций, количество, уточнение параметров со сверкой
// в 1С (TZ §9). На выходе — сводка заказа для менеджера (инструмент build_order_summary).

import type { Tenge, Uuid } from './ids.js';

/** Позиция корзины (in-flight, до превращения в OrderItem). */
export interface CartItem {
  /** Ссылка на товар в 1С (id/артикул). */
  productRef: string;
  name: string;
  qty: number;
  /** Уточнённые параметры (размер и т.п.). Должны быть сверены с 1С перед сводкой. */
  params?: Record<string, unknown>;
  /** Цена за единицу на момент добавления (из 1С), в тенге. */
  price: Tenge;
}

/** Текущее состояние корзины диалога. */
export interface Cart {
  conversationId: Uuid;
  items: CartItem[];
  /** Итоговая сумма по позициям, в тенге. */
  total: Tenge;
}

/** Аргументы добавления позиции (инструмент cart_add). */
export interface AddItemInput {
  productRef: string;
  qty: number;
  params?: Record<string, unknown>;
}

/** Частичное обновление позиции (инструмент cart_update); qty=0 — удалить. */
export interface UpdateItemInput {
  productRef: string;
  qty?: number;
  params?: Record<string, unknown>;
}

/** Готовая сводка заказа, передаётся менеджеру (TZ §9). */
export interface OrderSummary {
  orderId: Uuid;
  conversationId: Uuid;
  items: CartItem[];
  total: Tenge;
  /** Человекочитаемый текст сводки для менеджера. */
  text: string;
}

export interface CartService {
  /** Добавить/увеличить позицию. Цену берёт из 1С (InventoryProvider). */
  addItem(conversationId: Uuid, input: AddItemInput): Promise<Cart>;

  /** Текущее состояние корзины. */
  viewCart(conversationId: Uuid): Promise<Cart>;

  /** Изменить количество/параметры позиции (qty=0 → удалить). */
  updateItem(conversationId: Uuid, input: UpdateItemInput): Promise<Cart>;

  /** Зафиксировать заказ и построить сводку для менеджера. */
  buildOrderSummary(conversationId: Uuid): Promise<OrderSummary>;
}

// OWNER: PROMPT 2 (Каналы + Ingress + HTTP-сервер ядра).
//
// Белый список тестовых контактов (TZ §5): на тестах боту пишет только разрешённый контакт,
// остальные игнорируются. Источник — config.baileys.whitelist (env WHATSAPP_WHITELIST,
// список через запятую).
//
// FAIL-CLOSED для baileys (аудит §5.1): на тестовом канале пустой белый список = НИКОГО не
// пускаем (раньше пустой список ошибочно пускал всех — риск отвечать постороннему контакту).
// Для прод-каналов (whatsapp_cloud/instagram) белый список — не средство защиты, поэтому
// пустой список там по-прежнему означает «пускать всех».
//
// ALLOW-ALL (явный opt-in): одиночный sentinel '*' в WHATSAPP_WHITELIST = отвечать ВСЕМ, в т.ч.
// на baileys (прод-режим «отвечаем всем клиентам»). Дефолт без '*' не меняется (пустой = deny-all).
//
// Сравнение по «телефонному ключу»: берём часть до '@', отбрасываем суффикс устройства ':NN'
// и оставляем только цифры — так JID Baileys (77081234567@s.whatsapp.net, в т.ч. с device-id)
// и Cloud-номер (77081234567) сводятся к одному виду.

import type { AppConfig } from '../config/env.js';
import type { Whitelist } from './types.js';

/** Привести идентификатор отправителя к сравнимому виду: только цифры номера. */
export function phoneKey(from: string): string {
  const beforeAt = from.split('@')[0] ?? from;
  const beforeDevice = beforeAt.split(':')[0] ?? beforeAt;
  return beforeDevice.replace(/\D/g, '');
}

export interface WhitelistDeps {
  config: AppConfig;
}

export function createWhitelist(deps: WhitelistDeps): Whitelist {
  const allowed = new Set(
    deps.config.baileys.whitelist.map((entry) => phoneKey(entry)).filter((key) => key.length > 0),
  );
  const isEmpty = allowed.size === 0;
  // Пустой список: baileys → deny-all (fail-closed), прод-каналы → allow-all.
  const emptyMeansAllow = deps.config.channel !== 'baileys';
  // Явный opt-in «отвечать всем»: sentinel '*' (любой канал, включая baileys).
  const allowAll = deps.config.baileys.whitelist.some((entry) => entry.trim() === '*');

  return {
    isAllowed(from: string): boolean {
      if (allowAll) return true;
      if (isEmpty) return emptyMeansAllow;
      return allowed.has(phoneKey(from));
    },
  };
}

/**
 * Конфигурация Next.js (App Router) для деплоя на Vercel.
 *
 * @type {import('next').NextConfig}
 */
const nextConfig = {
  reactStrictMode: true,
  outputFileTracingRoot: import.meta.dirname,
  // Секреты (ADMIN_API_KEY, SUPABASE_SECRET_KEY, CRM_*) НЕ выносим в NEXT_PUBLIC —
  // они читаются только на сервере (route handlers, server components, middleware).
};

export default nextConfig;


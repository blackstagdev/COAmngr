// Plain, unauthenticated 200 for Render's health check. `/app` requires a
// Shopify session (redirects, not a clean 200) and `/` carries the
// embedded-app landing/login logic — neither is suitable.
import type { LoaderFunctionArgs } from "@remix-run/node";

export const loader = async (_args: LoaderFunctionArgs) => {
  return new Response("ok", { status: 200, headers: { "Content-Type": "text/plain" } });
};

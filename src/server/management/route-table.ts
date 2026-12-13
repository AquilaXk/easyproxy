import type { ManagementContext } from "./context";
import type { HttpMethod } from "./route-registry";

export type ManagementRouteHandler<Ctx = ManagementContext> = (
  ctx: Ctx,
) => Promise<Response | null> | Response | null;

export type ExactManagementRoute<Ctx = ManagementContext> =
  | {
      readonly method: HttpMethod;
      readonly path: string;
      readonly handle: ManagementRouteHandler<Ctx>;
    }
  | {
      readonly methods: readonly [HttpMethod, ...HttpMethod[]];
      readonly path: string;
      readonly handle: ManagementRouteHandler<Ctx>;
    };

export interface DynamicManagementRoute<Ctx = ManagementContext> {
  readonly match: (ctx: Ctx) => boolean;
  readonly handle: ManagementRouteHandler<Ctx>;
}

export type ManagementRouteDispatcher<Ctx = ManagementContext> = (
  ctx: Ctx,
) => Promise<Response | null>;

/**
 * Compile a declarative management route table into an O(1) exact-path lookup
 * with optional ordered dynamic fallback matchers. Duplicate `(method, path)`
 * entries fail immediately at registration time.
 */
export function createManagementRouteDispatcher<
  Ctx extends { req: Request; url: URL } = ManagementContext,
>(
  exactRoutes: readonly ExactManagementRoute<Ctx>[],
  dynamicRoutes: readonly DynamicManagementRoute<Ctx>[] = [],
): ManagementRouteDispatcher<Ctx> {
  const byPath = new Map<string, Map<string, ManagementRouteHandler<Ctx>>>();
  for (const route of exactRoutes) {
    let methods = byPath.get(route.path);
    if (!methods) {
      methods = new Map<string, ManagementRouteHandler<Ctx>>();
      byPath.set(route.path, methods);
    }
    const routeMethods = "method" in route ? [route.method] : route.methods;
    for (const method of routeMethods) {
      if (methods.has(method)) {
        throw new Error(`Duplicate management route registration: ${method} ${route.path}`);
      }
      methods.set(method, route.handle);
    }
  }
  return async (ctx: Ctx): Promise<Response | null> => {
    const exact = byPath.get(ctx.url.pathname)?.get(ctx.req.method);
    if (exact) {
      const response = await exact(ctx);
      if (response !== null) return response;
    }
    for (const dynamic of dynamicRoutes) {
      if (!dynamic.match(ctx)) continue;
      const response = await dynamic.handle(ctx);
      if (response !== null) return response;
    }
    return null;
  };
}

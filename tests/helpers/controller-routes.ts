/**
 * Every route a Nest controller declares, as `METHOD /path`, read from the
 * decorators' own metadata. A matrix test compares it with the routes it
 * lists, so a new endpoint fails the test until it is added there.
 *
 * `methods` is Nest's `RequestMethod`; the repository root cannot import it.
 */
export function controllerRoutes(
  controller: { readonly prototype: object },
  methods: Readonly<Record<number, string>>
): string[] {
  const metadata = (key: string, target: object): unknown =>
    (
      Reflect as unknown as {
        getMetadata(key: string, target: object): unknown;
      }
    ).getMetadata(key, target);
  const prototype = controller.prototype as Record<string, unknown>;
  return Object.getOwnPropertyNames(prototype).flatMap((name) => {
    const handler = prototype[name];
    if (typeof handler !== 'function') return [];
    const method = metadata('method', handler);
    if (typeof method !== 'number') return [];
    const path = [metadata('path', controller), metadata('path', handler)]
      .flatMap((part) => String(part).split('/'))
      .filter((part) => part !== '')
      .join('/');
    return [`${methods[method] ?? String(method)} /${path}`];
  });
}

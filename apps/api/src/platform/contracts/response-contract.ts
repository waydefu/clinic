import type { ZodType, input, output } from 'zod';

type DeepReadonly<T> = T extends readonly (infer Item)[]
  ? readonly DeepReadonly<Item>[]
  : T extends object
    ? { readonly [Key in keyof T]: DeepReadonly<T[Key]> }
    : T;
type KeyOf<T> = T extends unknown ? keyof T : never;
type At<T, Key> = T extends unknown
  ? Key extends keyof T
    ? T[Key]
    : never
  : never;
/** `Value` with every key the contract does not declare turned into `never`. */
type OnlyDeclared<Contract, Value> = Value extends readonly (infer Item)[]
  ? readonly OnlyDeclared<Extract<Contract, readonly unknown[]>[number], Item>[]
  : Value extends object
    ? {
        readonly [Key in keyof Value]: Key extends KeyOf<Contract>
          ? OnlyDeclared<At<Contract, Key>, Value[Key]>
          : never;
      }
    : Value;

/**
 * Validate server output without treating it as a malformed client request.
 *
 * The response schemas are strict, so one extra field from a service turns the
 * whole response into a 500. The parameter type makes that a compile error: a
 * missing, mistyped or undeclared field does not type-check. A field that
 * belongs to another branch of a union still passes here; the runtime check
 * below catches it.
 */
export function admitResponse<
  Schema extends ZodType,
  const Value extends DeepReadonly<input<Schema>>
>(
  schema: Schema,
  value: Value & OnlyDeclared<input<Schema>, Value>
): output<Schema> {
  const result = schema.safeParse(value);
  if (!result.success) {
    // A ZodError would map to client 400 and could carry private issue values.
    // Do not retain the payload, issues or a cause on this error.
    throw new Error('Invalid application response.');
  }
  return result.data;
}

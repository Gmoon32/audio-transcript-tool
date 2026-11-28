declare module 'node:test' {
  export default function test(
    name: string,
    fn: () => void | Promise<void>,
  ): void;
}

declare module 'node:assert/strict' {
  interface AssertStrict {
    equal<T>(actual: unknown, expected: T, message?: string): asserts actual is T;
    deepEqual(actual: unknown, expected: unknown, message?: string): void;
    ok(value: unknown, message?: string): asserts value;
    doesNotThrow(fn: () => unknown, message?: string): void;
    rejects(fn: () => Promise<unknown>, error?: RegExp | Error, message?: string): Promise<void>;
  }
  const assert: AssertStrict;
  export default assert;
}

/**
 * Minimal ambient module declarations for Node 26 built-in test runner modules
 * used strictly inside `*.test.ts`. Avoids pulling `@types/node` globally into
 * the DOM-only React/Vite TypeScript compilation.
 */
declare module 'node:test' {
  export interface TestContext {
    readonly name: string;
    skip(message?: string): void;
  }
  export function describe(name: string, fn: () => void | Promise<void>): void;
  export function it(
    name: string,
    fn: (t: TestContext) => void | Promise<void>,
  ): void;
  export function test(
    name: string,
    fn: (t: TestContext) => void | Promise<void>,
  ): void;
  export default test;
}

declare module 'node:assert/strict' {
  interface AssertStrict {
    (value: unknown, message?: string | Error): asserts value;
    ok(value: unknown, message?: string | Error): asserts value;
    equal<T>(actual: unknown, expected: T, message?: string | Error): asserts actual is T;
    notEqual(actual: unknown, expected: unknown, message?: string | Error): void;
    deepEqual<T>(actual: unknown, expected: T, message?: string | Error): asserts actual is T;
    notDeepEqual(actual: unknown, expected: unknown, message?: string | Error): void;
    match(string: string, regexp: RegExp, message?: string | Error): void;
    doesNotMatch(string: string, regexp: RegExp, message?: string | Error): void;
    throws(block: () => unknown, error?: RegExp | Function | Error, message?: string): void;
    doesNotThrow(block: () => unknown, message?: string | Error): void;
    rejects(block: Promise<unknown> | (() => Promise<unknown>), error?: RegExp | Function | Error, message?: string): Promise<void>;
    fail(message?: string | Error): never;
  }
  const assert: AssertStrict;
  export default assert;
}

declare module 'node:fs' {
  export function existsSync(path: string): boolean;
  export function readdirSync(path: string): string[];
  export function readFileSync(path: string): Uint8Array;
  export function readFileSync(path: string, encoding: 'utf8' | 'utf-8'): string;
}

declare module 'node:path' {
  export function join(...paths: string[]): string;
  export function resolve(...paths: string[]): string;
  export function basename(path: string, suffix?: string): string;
}

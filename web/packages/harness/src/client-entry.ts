import type { Context } from '@deepseek-ai/cordis'

/** Type-only public surface for the pre-bundled Browser plugin. */
export declare const name: string
export declare const inject: string[]
export declare function apply(ctx: Context): Promise<() => Promise<void> | void>

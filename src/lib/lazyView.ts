import { lazy, type ComponentType, type LazyExoticComponent } from "react";

type Module<T> = { default: T };
export type LazyView<T extends ComponentType<any>> = LazyExoticComponent<T> & {
  /** Load the view's code ahead of its first use. Safe to call again: the bundler keeps one copy. */
  preload: () => Promise<void>;
};

/**
 * `lazy`, for a view whose code is usually here before it is first shown.
 *
 * React's own suspends on the first render even then, since a promise never answers at once; and having shown a
 * placeholder, React holds the finished view back until 300 ms have passed. So a view that was loaded ahead answers
 * React at once, and is drawn in the same pass.
 */
export function lazyView<T extends ComponentType<any>>(load: () => Promise<Module<T>>): LazyView<T> {
  let loaded: Module<T> | undefined;
  const fetch = () => load().then((module) => (loaded = module));
  const atOnce = (module: Module<T>) => ({ then: (use: (module: Module<T>) => void) => use(module) }) as unknown as Promise<Module<T>>;
  const View = lazy(() => (loaded ? atOnce(loaded) : fetch()));
  return Object.assign(View, { preload: () => fetch().then(() => undefined) });
}

// @vitest-environment jsdom
import { describe, it, expect, beforeEach } from 'vitest';
import { createMemoryRouter, createBrowserRouter } from 'react-router-dom';
import { stripRouterHydrationData } from '@/lib/router-hydration-guard';

type Mutable = Record<string, unknown>;

/** Payload shaped exactly like React Router's serialized SSR errors. */
function poisonedHydrationData(subType: string) {
  return {
    loaderData: {},
    actionData: null,
    errors: {
      root: { __type: 'Error', __subType: subType, message: 'boom' },
    },
  };
}

describe('SSR hydration error path (deserializeErrors)', () => {
  beforeEach(() => {
    (window as unknown as Mutable).__evilConstructed = 0;
    (window as unknown as Mutable).EvilCtor = class EvilCtor {
      constructor() {
        (window as unknown as Mutable).__evilConstructed =
          ((window as unknown as Mutable).__evilConstructed as number) + 1;
      }
    };
  });

  it('does not instantiate an arbitrary window constructor once hydration data is stripped', () => {
    (window as unknown as Mutable).__staticRouterHydrationData =
      poisonedHydrationData('EvilCtor');

    stripRouterHydrationData();

    const router = createBrowserRouter([{ path: '/', element: null }]);

    expect((window as unknown as Mutable).__evilConstructed).toBe(0);
    expect(router.state.errors).toBeNull();
    router.dispose();
  });

  it('locks the hydration slot so a payload cannot be re-injected', () => {
    const fakeWindow = {
      __staticRouterHydrationData: poisonedHydrationData('XMLHttpRequest'),
    } as unknown as Window & typeof globalThis;

    stripRouterHydrationData(fakeWindow);
    expect((fakeWindow as unknown as Mutable).__staticRouterHydrationData).toBeUndefined();

    try {
      (fakeWindow as unknown as Mutable).__staticRouterHydrationData =
        poisonedHydrationData('Function');
    } catch {
      /* non-writable in strict mode */
    }
    expect((fakeWindow as unknown as Mutable).__staticRouterHydrationData).toBeUndefined();
  });

  it('never constructs an injected type for hydration data passed to a router', () => {
    const router = createMemoryRouter([{ path: '/', element: null }], {
      hydrationData: poisonedHydrationData('EvilCtor'),
    });

    const error = router.state.errors?.root;
    expect((window as unknown as Mutable).__evilConstructed).toBe(0);
    expect(
      error instanceof ((window as unknown as Mutable).EvilCtor as new () => unknown),
    ).toBe(false);
    router.dispose();
  });
});

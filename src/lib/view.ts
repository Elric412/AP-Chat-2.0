export function useView() {
  return {
    threadId: null as string | null,
    openThread: (_id: string) => {},
    openHome: () => {},
    openPricing: () => {},
  };
}

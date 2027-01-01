export function useModelAccess() {
  return {
    isPaid: true,
    locked: (_key: string) => false,
  };
}

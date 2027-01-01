import { useState, useCallback } from "react";

export function useAskBeforeBigPastePref(): [boolean, (val: boolean) => void] {
  const [ask, setAsk] = useState<boolean>(true);
  const setter = useCallback((val: boolean) => setAsk(val), []);
  return [ask, setter];
}

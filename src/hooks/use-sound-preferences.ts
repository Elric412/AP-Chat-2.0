import { useCallback, useEffect, useState } from 'react';
import { soundManager, type SoundCategory, type SoundPreferences } from '../lib/sound';

export function useSoundPreferences() {
  const [prefs, setPrefs] = useState<SoundPreferences>(() => soundManager.getPreferences());

  useEffect(() => {
    setPrefs(soundManager.getPreferences());
    return soundManager.subscribe(setPrefs);
  }, []);

  const setEnabled = useCallback((enabled: boolean) => {
    soundManager.setEnabled(enabled);
  }, []);

  const setVolume = useCallback((volume: number) => {
    soundManager.setVolume(volume);
  }, []);

  const setCategoryEnabled = useCallback((category: SoundCategory, enabled: boolean) => {
    soundManager.setCategoryEnabled(category, enabled);
  }, []);

  const setQuietWhileFocused = useCallback((quiet: boolean) => {
    soundManager.setQuietWhileFocused(quiet);
  }, []);

  return {
    prefs,
    setEnabled,
    setVolume,
    setCategoryEnabled,
    setQuietWhileFocused,
  };
}

import { describe, it, expect } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

import App from '../App';

// JSDOM has no ResizeObserver; the composer's menus observe their own size.
class MockResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}
(global as unknown as { ResizeObserver: unknown }).ResizeObserver = MockResizeObserver;

// JSDOM does not implement scrollIntoView; the header picker scrolls the
// highlighted row into view on open and on arrow-key navigation.
Element.prototype.scrollIntoView = () => {};

/**
 * The duplicate composer model pill was removed, so the header selector is the
 * app's only model menu. It must still open and filter inside the providers the
 * real App installs — this drives that path end to end.
 */
describe('model menu', () => {
  it('opens the header model selector and renders matching models', async () => {
    render(<App />);

    const trigger = await screen.findByRole(
      'button',
      { name: 'Select model' },
      { timeout: 5000 },
    );
    fireEvent.click(trigger);

    const box = await screen.findByRole('textbox', { name: 'Search models' });
    fireEvent.change(box, { target: { value: 'gemini' } });

    await waitFor(() => {
      const options = document.querySelectorAll('[role="option"]');
      expect(options.length).toBeGreaterThan(0);
    });
  }, 20000);
});

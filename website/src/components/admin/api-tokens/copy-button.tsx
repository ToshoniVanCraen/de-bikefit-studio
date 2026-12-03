'use client';

import { useState } from 'react';

import { Button } from '@/components/ui/button';

/**
 * Copies `text` to the clipboard. The text never leaves the browser; when the
 * clipboard is refused the button says so instead of claiming success.
 */
export function CopyButton({ text, label }: { text: string; label: string }) {
  const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle');

  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(text);
          setState('copied');
        } catch {
          setState('failed');
        }
      }}
    >
      {state === 'copied' ? 'Gekopieerd' : state === 'failed' ? 'Kopiëren lukt niet' : label}
    </Button>
  );
}

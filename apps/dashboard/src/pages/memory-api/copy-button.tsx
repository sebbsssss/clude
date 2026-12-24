import { useState } from 'react';

export function CopyButton({ text }: { text: string }) {
  const [label, setLabel] = useState('Copy');
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setLabel('Copied');
    } catch {
      setLabel('Select the text to copy it'); // the browser does not allow it
    }
    window.setTimeout(() => setLabel('Copy'), 2000);
  };
  return <button type="button" className="mapi-plain" onClick={() => void copy()}>{label}</button>;
}

import { useState } from 'react';
import { CopyButton } from './copy-button';

const API = `${import.meta.env.VITE_API_BASE || window.location.origin}/api/v1`;

const SAMPLES = {
  JavaScript: `npm install @clude/memory

import { MemoryClient } from '@clude/memory';

const memory = new MemoryClient(); // reads CLUDE_API_KEY

await memory.add('I moved to Lisbon and I am allergic to peanuts', { userId: 'mia' });

const { results } = await memory.search('Where does she live?', { userId: 'mia' });
console.log(results[0].memory);`,
  Python: `pip install clude-memory

from clude_memory import MemoryClient

memory = MemoryClient()  # reads CLUDE_API_KEY

memory.add("I moved to Lisbon and I am allergic to peanuts", user_id="mia")

found = memory.search("Where does she live?", user_id="mia")
print(found["results"][0]["memory"])`,
  curl: `curl ${API}/memories \\
  -H "Authorization: Bearer $CLUDE_API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{"messages": "I moved to Lisbon and I am allergic to peanuts", "user_id": "mia"}'

curl ${API}/memories/search \\
  -H "Authorization: Bearer $CLUDE_API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{"query": "Where does she live?", "user_id": "mia"}'`,
};
type Language = keyof typeof SAMPLES;

export function FirstSteps() {
  const [language, setLanguage] = useState<Language>('JavaScript');
  return (
    <div className="mapi-steps">
      <p>
        Set the key as <code>CLUDE_API_KEY</code> on your server and try this:
      </p>
      <div className="mapi-tabs" role="group" aria-label="Language">
        {(['JavaScript', 'Python', 'curl'] as const).map((l) => (
          <button key={l} type="button" aria-pressed={l === language} onClick={() => setLanguage(l)}>{l}</button>
        ))}
        <CopyButton text={SAMPLES[language]} />
      </div>
      <pre>{SAMPLES[language]}</pre>
    </div>
  );
}

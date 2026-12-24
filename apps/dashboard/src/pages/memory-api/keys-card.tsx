import { useState } from 'react';
import type { FormEvent } from 'react';
import { memoryApi, type ApiKey } from '../../lib/memory-api';
import { CopyButton } from './copy-button';
import { FirstSteps } from './first-steps';
import { useAction } from './use-action';

const day = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });

export function KeysCard({ keys, isNew, onChange }: { keys: ApiKey[]; isNew: boolean; onChange: () => Promise<void> }) {
  const { busy, error, run } = useAction();
  const [name, setName] = useState('');
  const [fresh, setFresh] = useState<{ id: string; key: string } | null>(null);
  const [asking, setAsking] = useState<string | null>(null); // the key somebody is about to delete

  const create = (e: FormEvent) => {
    e.preventDefault();
    void run(async () => {
      setFresh(await memoryApi.createKey(name.trim() || 'My app'));
      setName('');
      await onChange();
    });
  };
  const remove = (id: string) =>
    void run(async () => {
      await memoryApi.deleteKey(id);
      setAsking(null);
      if (fresh?.id === id) setFresh(null);
      await onChange();
    });

  return (
    <section className="mapi-card">
      <h2>Keys</h2>
      <p>
        {keys.length === 0
          ? 'Your app opens the API with a key. Create one and you are a minute away from the first memory.'
          : 'Keep keys on your server. A key inside a web page or a mobile app can be read by everybody.'}
      </p>

      {fresh && (
        <div className="mapi-fresh" role="status">
          <strong>Copy your new key now. We only keep a fingerprint of it and cannot show it again.</strong>
          <div className="mapi-copyline">
            <code>{fresh.key}</code>
            <CopyButton text={fresh.key} />
          </div>
        </div>
      )}
      {(fresh || (isNew && keys.length > 0)) && <FirstSteps />}

      {keys.length > 0 && (
        <ul className="mapi-keys">
          {keys.map((key) => (
            <li key={key.id}>
              <div>
                <strong>{key.name}</strong>
                <code>{key.hint}</code>
              </div>
              <span className="mapi-small">
                Created {day.format(new Date(key.created_at))} · {key.last_used_at ? `last used ${day.format(new Date(key.last_used_at))}` : 'never used'}
              </span>
              {asking === key.id ? (
                <span className="mapi-ask">
                  Programs with this key stop working.
                  <button className="mapi-danger" disabled={busy} onClick={() => remove(key.id)}>Delete it</button>
                  <button className="mapi-plain" onClick={() => setAsking(null)}>Keep it</button>
                </span>
              ) : (
                <button className="mapi-plain" aria-label={`Delete the key ${key.name}`} onClick={() => setAsking(key.id)}>Delete</button>
              )}
            </li>
          ))}
        </ul>
      )}

      <form className="mapi-line" onSubmit={create}>
        <input
          value={name}
          onChange={(e) => setName(e.target.value)}
          maxLength={60}
          placeholder="Name of your app, for example Support bot"
          aria-label="Name of the new key"
        />
        <button className="mapi-main" disabled={busy}>{busy ? 'One moment…' : 'Create key'}</button>
      </form>
      {error && <p className="mapi-error" role="alert">{error}</p>}
    </section>
  );
}

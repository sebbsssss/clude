import { useEffect, useState } from 'preact/hooks';
import { call, said } from '../api';
import { Waiting } from '../icons';
import { start } from '../state';
import type { Connection } from '../types';
import { CopyLine, day, Doing, sure, tell } from '../ui';

export function ConnectPage() {
  const address = `${start.value!.site}/mcp`;
  const [connected, setConnected] = useState<Connection[] | null>(null);
  const [app, setApp] = useState(0);
  const load = () =>
    call<{ results: Connection[] }>('GET', '/connections').then(
      (it) => setConnected(it.results),
      () => setConnected((now) => now ?? []),
    );
  useEffect(() => {
    document.title = 'Connect apps · Clude';
    void load();
    // They come back here after connecting somewhere else.
    const back = () => document.visibilityState === 'visible' && void load();
    document.addEventListener('visibilitychange', back);
    return () => document.removeEventListener('visibilitychange', back);
  }, []);
  const disconnect = async (it: Connection) => {
    const yes = await sure({
      title: `Disconnect ${it.name}?`,
      text: `${it.name} can then no longer read or add notes. What it has added stays.`,
      action: 'Disconnect',
    });
    if (!yes) return;
    try {
      await call('DELETE', `/connections/${it.id}`);
      setConnected((all) => all && all.filter((one) => one.id !== it.id));
    } catch (error) {
      tell(said(error));
    }
  };
  const apps = guides(address);
  const guide = apps[app]!;
  return (
    <main class="page">
      <header>
        <h1>Connect the apps you use</h1>
        <p>A connected app can look up your notes and add new ones. It never sees your chats, your attachments or your account.</p>
      </header>
      <CopyLine text={address} />

      <div class="tabs" role="tablist" aria-label="Which app">
        {apps.map((it, n) => (
          <button
            type="button"
            role="tab"
            key={it.name}
            id={`tab-${n}`}
            aria-selected={n === app}
            aria-controls="guide"
            tabIndex={n === app ? 0 : -1}
            onClick={() => setApp(n)}
            onKeyDown={(event) => {
              const step = { ArrowRight: 1, ArrowLeft: -1 }[event.key];
              if (!step) return;
              const next = (n + step + apps.length) % apps.length;
              setApp(next);
              document.getElementById(`tab-${next}`)?.focus();
            }}
          >
            {it.name}
          </button>
        ))}
      </div>
      <section class="guide" id="guide" role="tabpanel" aria-labelledby={`tab-${app}`}>
        {guide.steps}
      </section>

      <section>
        <h2>Connected</h2>
        {!connected && <Waiting />}
        {connected && !connected.length && <p class="hint">No app yet. As soon as one is connected, it shows up here.</p>}
        {connected && connected.length > 0 && (
          <ul class="rows">
            {connected.map((it) => (
              <li key={it.id}>
                <div>
                  <b>{it.name}</b>
                  <small>
                    since {day(it.created_at)}
                    {it.last_used_at ? `, last used ${day(it.last_used_at)}` : ', not used yet'}
                  </small>
                </div>
                <Doing class="button quiet small" onClick={() => disconnect(it)}>
                  Disconnect
                </Doing>
              </li>
            ))}
          </ul>
        )}
      </section>
    </main>
  );
}

function guides(address: string) {
  const elsewhere = { target: '_blank', rel: 'noopener' };
  const cursor = `cursor://anysphere.cursor-deeplink/mcp/install?name=clude&config=${encodeURIComponent(btoa(JSON.stringify({ type: 'http', url: address })))}`;
  return [
    {
      name: 'Claude',
      steps: (
        <>
          <ol class="steps">
            <li>
              Open{' '}
              <a href="https://claude.ai/customize/connectors" {...elsewhere}>
                Connectors in Claude
              </a>
              , choose “Add” and then “Add custom connector”.
            </li>
            <li>Paste the address from above and choose “Continue”. Claude finds out by itself how to sign in. Choose “Add”.</li>
            <li>Choose “Connect” and allow it here.</li>
          </ol>
          <p class="hint">
            Clude is then there in the browser, on the desktop and on your phone. Claude's free plan has room for one connector of this kind. In a Team or
            Enterprise plan an owner adds it in the organization's settings first.{' '}
            <a href="https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp" {...elsewhere}>
              Claude's own guide
            </a>
          </p>
        </>
      ),
    },
    {
      name: 'ChatGPT',
      steps: (
        <>
          <ol class="steps">
            <li>In the browser, open Settings, then Apps, then Advanced settings, and switch on Developer mode.</li>
            <li>Choose “Create app”, name it Clude and paste the address from above. Leave the sign-in on OAuth.</li>
            <li>Sign in and allow it here. In a chat, choose Clude with the plus sign.</li>
          </ol>
          <p class="hint">
            OpenAI decides which plans may do this, and sometimes changes where it is found.{' '}
            <a href="https://help.openai.com/en/articles/12584461-developer-mode-and-mcp-apps-in-chatgpt" {...elsewhere}>
              OpenAI's own guide
            </a>
          </p>
        </>
      ),
    },
    {
      name: 'Claude Code',
      steps: (
        <ol class="steps">
          <li>
            Run this in your terminal:
            <CopyLine text={`claude mcp add --transport http --scope user clude ${address}`} />
          </li>
          <li>
            Start Claude Code, type <code>/mcp</code>, choose clude and sign in.
          </li>
        </ol>
      ),
    },
    {
      name: 'Cursor',
      steps: (
        <>
          <ol class="steps">
            <li>
              <a class="button small" href={cursor}>
                Add Clude to Cursor
              </a>
            </li>
            <li>Agree to it in Cursor, and sign in when it asks you to.</li>
          </ol>
          <p class="hint">
            If the button does nothing, put this into the file <code>~/.cursor/mcp.json</code>:
          </p>
          <CopyLine text={JSON.stringify({ mcpServers: { clude: { url: address } } })} />
        </>
      ),
    },
    {
      name: 'VS Code',
      steps: (
        <ol class="steps">
          <li>
            Run this in your terminal:
            <CopyLine text={`code --add-mcp '${JSON.stringify({ name: 'clude', type: 'http', url: address })}'`} />
          </li>
          <li>Open the chat of Copilot, choose Agent, and sign in when it asks you to.</li>
        </ol>
      ),
    },
    {
      name: 'Another app',
      steps: (
        <p>
          Clude speaks MCP, the standard most AI apps use to connect to other services. Look in the settings of the app for “MCP server” or “connector”, and
          enter the address from above. The app sends you here to sign in.
        </p>
      ),
    },
  ];
}

/**
 * "Connect an AI agent" dialog (click the MCP pill in the status bar): how to add the
 * PatchToy MCP server (npm package patchtoy-mcp, mcp/README.md) to any MCP client, on
 * macOS, Windows and Linux, and how to watch the agent work in this tab.
 * Styles: .pt-modal--mcp / .mcp-* in style.css.
 */
import { UIHelpers, h } from '../UIHelpers.js';

const PKG = 'patchtoy-mcp';
const DOCS_URL = 'https://github.com/pyroxenite/PatchToy/blob/main/mcp/README.md';
const OS_LIST = [['mac', 'macOS'], ['win', 'Windows'], ['linux', 'Linux']];

function detectOs() {
    const p = `${navigator.userAgentData?.platform || ''} ${navigator.platform || ''} ${navigator.userAgent || ''}`;
    if (/win/i.test(p)) return 'win';
    if (/mac|iphone|ipad/i.test(p)) return 'mac';
    return 'linux';
}

/** npx needs a shell on Windows for most clients. -> { command, args } */
function launch(os) {
    return os === 'win'
        ? { command: 'cmd', args: ['/c', 'npx', '-y', PKG] }
        : { command: 'npx', args: ['-y', PKG] };
}
const cmdLine = (os) => { const l = launch(os); return [l.command, ...l.args].join(' '); };
const mcpServersJson = (os) => JSON.stringify({ mcpServers: { patchtoy: launch(os) } }, null, 2);

/**
 * Clients: { id, label, steps(os) -> [{ text, code?, lang? }] }. Text may hold <code>…</code>
 * (static strings only, never user data).
 */
const CLIENTS = [
    {
        id: 'claude-code', label: 'Claude Code',
        steps: (os) => [
            { text: 'Run this once in a terminal:', code: `claude mcp add --scope user patchtoy -- ${cmdLine(os)}` },
            { text: 'Start <code>claude</code> and check that <code>/mcp</code> lists <b>patchtoy</b>.' },
        ],
    },
    {
        id: 'claude-desktop', label: 'Claude Desktop',
        steps: (os) => os === 'linux'
            ? [{ text: 'Claude Desktop is not available on Linux: use Claude Code, or another client below.' }]
            : [
                { text: `Open <b>Settings → Developer → Edit Config</b>. That opens <code>${os === 'win' ? '%APPDATA%\\Claude\\claude_desktop_config.json' : '~/Library/Application Support/Claude/claude_desktop_config.json'}</code>. Add the <code>patchtoy</code> server to <code>mcpServers</code>:`, code: mcpServersJson(os), lang: 'json' },
                { text: 'Quit and reopen Claude Desktop.' },
            ],
    },
    {
        id: 'cursor', label: 'Cursor',
        steps: (os) => [
            { text: `Open <b>Cursor Settings → MCP → Add new global MCP server</b> (the file <code>${os === 'win' ? '%USERPROFILE%\\.cursor\\mcp.json' : '~/.cursor/mcp.json'}</code>) and add:`, code: mcpServersJson(os), lang: 'json' },
        ],
    },
    {
        id: 'vscode', label: 'VS Code',
        steps: (os) => [
            { text: 'For GitHub Copilot agent mode. Run <b>MCP: Open User Configuration</b> from the Command Palette and add:', code: JSON.stringify({ servers: { patchtoy: { type: 'stdio', ...launch(os) } } }, null, 2), lang: 'json' },
            { text: 'Start the server from the file (or <b>MCP: List Servers</b>), then pick Agent mode in the chat.' },
        ],
    },
    {
        id: 'windsurf', label: 'Windsurf',
        steps: (os) => [
            { text: 'Open <b>Windsurf Settings → Cascade → MCP Servers → View raw config</b> (<code>mcp_config.json</code>) and add:', code: mcpServersJson(os), lang: 'json' },
            { text: 'Refresh the server list in Cascade.' },
        ],
    },
    {
        id: 'codex', label: 'Codex',
        steps: (os) => [
            { text: 'Run once in a terminal:', code: `codex mcp add patchtoy -- ${cmdLine(os)}` },
            { text: 'Or add it to <code>~/.codex/config.toml</code>:', code: `[mcp_servers.patchtoy]\ncommand = "${launch(os).command}"\nargs = [${launch(os).args.map(a => `"${a}"`).join(', ')}]\nstartup_timeout_sec = 60`, lang: 'toml' },
        ],
    },
    {
        id: 'gemini', label: 'Gemini CLI',
        steps: (os) => [
            { text: 'Run once in a terminal:', code: `gemini mcp add --scope user patchtoy ${cmdLine(os)}` },
            { text: 'Check it with <code>/mcp</code> in Gemini CLI.' },
        ],
    },
    {
        id: 'other', label: 'Other',
        steps: (os) => [
            { text: 'Any client that supports MCP servers over <b>stdio</b> works. The command is:', code: cmdLine(os) },
            { text: 'Most clients take it in this JSON shape (some name the key <code>servers</code>):', code: mcpServersJson(os), lang: 'json' },
        ],
    },
];

const LS_CLIENT = 'patchtoy_mcp_client';
const LS_OS = 'patchtoy_mcp_os';

function hasPairing() {
    try { return localStorage.getItem('patchtoyBridge') === 'on' && !!localStorage.getItem('patchtoy_bridge_pairing'); } catch (e) { return false; }
}

function stored(key, fallback, valid) {
    try { const v = localStorage.getItem(key); return valid(v) ? v : fallback; } catch (e) { return fallback; }
}

function copyButton(text) {
    const btn = UIHelpers.button('Copy', { size: 'sm', icon: 'copy' });
    btn.classList.add('mcp-copy');
    btn.addEventListener('click', async () => {
        try {
            await navigator.clipboard.writeText(text);
            btn.setLabel('Copied');
            setTimeout(() => btn.setLabel('Copy'), 1400);
        } catch (e) {
            UIHelpers.toast('Could not copy: select the text and copy it', 'error');
        }
    });
    return btn;
}

function segmented(items, current, onPick, className = '') {
    const row = h('div', { className: `mcp-seg ${className}`, role: 'tablist' });
    for (const [id, label] of items) {
        const b = h('button', { className: 'mcp-seg-btn', type: 'button', role: 'tab', text: label });
        b.dataset.id = id;
        b.setAttribute('aria-selected', String(id === current));
        b.addEventListener('click', () => {
            for (const x of row.children) x.setAttribute('aria-selected', String(x === b));
            onPick(id);
        });
        row.appendChild(b);
    }
    return row;
}

export class McpDialog {
    constructor(app) {
        this.app = app;
        this.modal = null;
    }

    isOpen() {
        return !!(this.modal && !this.modal.closed);
    }

    toggle() {
        if (this.isOpen()) this.modal.close();
        else this.open();
    }

    open() {
        if (this.isOpen()) return this.modal;
        const m = UIHelpers.createModal({
            kicker: 'AI agents · MCP',
            title: 'Connect an AI agent',
            subtitle: 'PatchToy has an MCP server: any AI agent that supports MCP (Claude, Cursor, Copilot, Codex, Gemini…) can create, edit and render patches for you.',
            className: 'pt-modal--mcp',
            onClose: () => {
                window.removeEventListener('patchtoy:bridge-status', onStatus);
                if (this.modal === m) this.modal = null;
            },
        });
        this.modal = m;

        // ---- Status of this tab
        const status = h('div', { className: 'mcp-status' });
        const renderStatus = () => {
            const b = this.app.shell?.bridge || {};
            status.classList.toggle('is-connected', !!b.connected);
            status.innerHTML = '';
            status.append(
                h('span', { className: 'sb-led' }),
                h('span', { text: b.connected ? `${b.clientName || 'An agent'} is connected to this tab` : (hasPairing() ? 'This browser is paired: it connects when your agent runs' : 'No agent connected to this tab') })
            );
        };
        const onStatus = () => requestAnimationFrame(renderStatus);
        window.addEventListener('patchtoy:bridge-status', onStatus);
        renderStatus();

        let os = stored(LS_OS, detectOs(), v => OS_LIST.some(([id]) => id === v));
        let client = stored(LS_CLIENT, 'claude-code', v => CLIENTS.some(c => c.id === v));

        // ---- 1. Requirements
        const req = h('section', { className: 'mcp-step' });
        req.append(
            h('div', { className: 'mcp-step-title', html: '<span class="mcp-num">1</span>Install Node.js and Chrome' }),
            h('p', { className: 'mcp-text', html: 'The server runs on your computer with <a href="https://nodejs.org" target="_blank" rel="noopener">Node.js</a> 18 or newer. When no PatchToy tab is open it works in a hidden Google Chrome or Microsoft Edge window, so one of those must be installed.' })
        );

        // ---- 2. Add the server to the client
        const add = h('section', { className: 'mcp-step' });
        const instructions = h('div', { className: 'mcp-instructions' });
        const renderInstructions = () => {
            instructions.innerHTML = '';
            const c = CLIENTS.find(x => x.id === client);
            for (const step of c.steps(os)) {
                instructions.appendChild(h('p', { className: 'mcp-text', html: step.text }));
                if (step.code) {
                    const wrap = h('div', { className: 'mcp-code' });
                    wrap.append(h('pre', { text: step.code }), copyButton(step.code));
                    instructions.appendChild(wrap);
                }
            }
        };
        const remember = (k, v) => { try { localStorage.setItem(k, v); } catch (e) { /* ignore */ } };
        add.append(
            h('div', { className: 'mcp-step-title', html: '<span class="mcp-num">2</span>Add PatchToy to your agent' }),
            segmented(CLIENTS.map(c => [c.id, c.label]), client, (id) => { client = id; remember(LS_CLIENT, id); renderInstructions(); }, 'mcp-seg--clients'),
            segmented(OS_LIST, os, (id) => { os = id; remember(LS_OS, id); renderInstructions(); }, 'mcp-seg--os'),
            instructions
        );
        renderInstructions();

        // ---- 3. Use it
        const projectsDir = () => (os === 'win' ? '%USERPROFILE%\\PatchToy\\projects' : '~/PatchToy/projects');
        const use = h('section', { className: 'mcp-step' });
        const useText = h('p', { className: 'mcp-text' });
        const renderUse = () => {
            useText.innerHTML = `Ask your agent something like <i>“Make a PatchToy patch with a glowing plasma that pulses to the beat”</i>. It works in the background and saves projects in <code>${projectsDir()}</code> (open one here with <b>Open file…</b> in the Open panel).`;
        };
        renderUse();
        add.querySelector('.mcp-seg--os').addEventListener('click', renderUse);
        use.append(
            h('div', { className: 'mcp-step-title', html: '<span class="mcp-num">3</span>Ask for a patch' }),
            useText,
            h('div', { className: 'mcp-step-title mcp-step-title--sub', text: 'Watch it live in your browser' }),
            h('p', { className: 'mcp-text', html: 'Ask your agent to <i>“show it in my browser”</i>. It opens PatchToy in a new tab, and PatchToy asks you to allow the connection. If your browser asks to access devices on your local network, allow that too: the agent runs on your computer. After that, your PatchToy tabs reconnect on their own whenever the agent runs, and you can edit alongside it.' }),
            h('p', { className: 'mcp-text mcp-text--faint', text: 'Works in Chrome, Edge and Firefox. Safari may block the connection to your computer.' })
        );

        m.body.append(status, req, add, use);

        const docs = h('a', { className: 'pt-btn pt-btn--ghost', href: DOCS_URL, target: '_blank', rel: 'noopener', text: 'Full documentation' });
        const footer = [docs, h('span', { className: 'pt-spacer' })];
        if (hasPairing() || this.app.shell?.bridge?.connected) {
            footer.push(UIHelpers.button('Disconnect this browser', {
                onClick: async () => {
                    const { forgetPairing } = await import('../../automation/BridgeClient.js');
                    forgetPairing();
                    UIHelpers.toast('This browser no longer connects to AI agents. Ask your agent to show PatchToy in your browser to pair again.', 'info');
                    m.close();
                },
            }));
        }
        const done = UIHelpers.button('Done', { variant: 'primary', onClick: () => m.close() });
        footer.push(done);
        m.footer.append(...footer);
        requestAnimationFrame(() => done.focus());
        return m;
    }
}

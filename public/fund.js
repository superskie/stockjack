/* Stockjack "Fund the pot" sheet: the HOST funds the pot from their own wallet (chain mode).
 * Shared by phone.html (phone host) and tv-live.js (TV host). Classic script, exposes window.SJFund.
 *   SJFund.init({send, toast, isHost, kind:'phone'|'tv', loadBA})
 *   SJFund.onState(s)   every state (shows the sheet while host.chain.status is a funding step)
 *   SJFund.onMsg(m)     server messages fundPlan / fundReady / cancelTicket / error (returns true if used)
 *   SJFund.abort()      host stops a funded game before the end and gets the pot refunded
 * Flow: Connect wallet (Base Account passkey, or any injected EIP-1193 wallet) -> server tops the
 * wallet up with test USDC and a little gas -> the wallet sends approve + openPot in one batch
 * (wallet_sendCalls, EIP-5792) or as two transactions -> the server sees PotOpened and the game starts.
 * Fallback: "Use a demo pot (sponsored)", clearly labelled as sponsored by Stockjack on testnet.
 * MAINNET (state.net.mainnet, Base 8453): real USDC from the host's wallet, nothing is topped up, no demo pot.
 * The host ticks the eligibility box first ({t:'fundEligible'}, only then the server releases the plan),
 * sees the wallet's real USDC balance, and confirms a "This uses real money" step. The approve is for the
 * exact pot total. A plan older than 5 minutes is re-quoted ({t:'fundReplan'}) before the wallet sends it.
 * MAINNET, two funding modes (toggle, {t:'fundMode', mode}, shown when state.net.tokens): "Pay with USDC" or
 * "Use stock I own". In tokens mode the server reads the wallet's stock ({t:'fundHoldings'}), re-plans the gifts
 * onto it, and the plan's calls are one exact approve per stock token + openPotTokens (the last call). */
(function () {
  'use strict';
  const STEPS = ['planning', 'awaiting', 'preparing', 'ready', 'confirming'];
  const BA_URL = '/vendor/base-account.js'; // vendored single-file ESM bundle of @base-org/account@2.6.0
  let O = { send: () => false, toast: () => {}, isHost: () => false, kind: 'phone' };
  let S = null, plan = null, prov = null, addr = null, walletKind = '', busy = '', localErr = '', root = null, lastHtml = '', txLink = '', cancelBusy = false;
  let elig = false, confirmOn = false, planAt = 0, planWait = null, hold = null;
  const modeOf = () => { const c = chainOf(S); return c && c.mode === 'tokens' ? 'tokens' : 'usdc'; };
  const fmtSh = v => { const n = +v; return (n >= 0.01 ? n.toFixed(4) : n.toFixed(6)).replace(/0+$/, '').replace(/\.$/, ''); };
  const andList = a => a.length < 2 ? a.join('') : a.slice(0, -1).join(', ') + ' and ' + a[a.length - 1];
  const MN = () => !!((S && S.net && S.net.mainnet) || (plan && plan.mainnet));
  const NETI = () => (S && S.net) || {};
  const ELIG = "I'm 18+, not a US person, and not in a restricted or sanctioned country";
  const MFOOT = 'Real Coinbase tokenized stocks on Base. Not available to US persons. Beta, pots capped at $50.';
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const usd = v => '$' + (Number.isInteger(+v) ? String(+v) : (+v).toFixed(2));
  const short = a => a ? a.slice(0, 6) + '...' + a.slice(-4) : '';
  const injected = () => typeof window.ethereum === 'object' && window.ethereum && typeof window.ethereum.request === 'function';
  const httpsUrl = u => (typeof u === 'string' && /^https:\/\/[^\s"'<>]+$/i.test(u) ? u : ''); // links only ever go to https pages

  /* ---- What the wallet is asked to sign is checked here, not only trusted. The sheet says "approves exactly $X,
   * nothing more": these checks make that true even if the answer of the server was changed on the way (proxy,
   * tunnel) or the server itself misbehaves. A plan that fails is never handed to the wallet. ---- */
  const SEL = { approve: '0x095ea7b3', openPot: '0xb41e8fed', openPotTokens: '0x3f6adb21', cancelV6: '0x5500dab4', cancelV5: '0x1c9e742e' };
  const BASE_USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913'; // USDC on Base mainnet (Circle)
  const isAddr = a => typeof a === 'string' && /^0x[0-9a-fA-F]{40}$/.test(a) && !/^0x0{40}$/.test(a);
  const isHex = d => typeof d === 'string' && /^0x([0-9a-fA-F]{2})*$/.test(d);
  const lc = a => String(a).toLowerCase();
  const sel = d => d.slice(0, 10).toLowerCase();
  const word = (d, i) => d.slice(10 + 64 * i, 74 + 64 * i).toLowerCase();
  /** '' when p.calls are exactly: one exact approve per token to the escrow, then ONE pot call to that escrow.
   *  Otherwise a short reason. USDC mode: one approve, on USDC, for exactly the total the sheet shows. */
  function checkPlan(p) {
    try {
      const cs = p && p.calls, tok = (p.mode || 'usdc') === 'tokens';
      if (!Array.isArray(cs) || cs.length < 2 || cs.length > 13) return 'calls';
      if (!cs.every(c => c && isAddr(c.to) && isHex(c.data) && c.data.length >= 10 && (c.value == null || /^0x0*$/.test(c.value)))) return 'call';
      if (Number(p.chainId) !== parseInt(p.chainHex, 16) || (S && S.net && S.net.mainnet && Number(p.chainId) !== 8453)) return 'network';
      const last = cs[cs.length - 1], ap = cs.slice(0, -1), esc20 = '0'.repeat(24) + lc(p.escrow).slice(2);
      if (!isAddr(p.escrow) || lc(last.to) !== lc(p.escrow)) return 'escrow';
      if (sel(last.data) !== (tok ? SEL.openPotTokens : SEL.openPot)) return 'pot call';
      for (const a of ap) {
        if (a.data.length !== 138 || sel(a.data) !== SEL.approve) return 'approve';
        if (word(a.data, 0) !== esc20) return 'spender';
        if (lc(a.to) === lc(p.escrow)) return 'token';
      }
      if (new Set(ap.map(a => lc(a.to))).size !== ap.length) return 'token twice';
      if (!tok) {
        if (ap.length !== 1 || !isAddr(p.usdc) || lc(ap[0].to) !== lc(p.usdc)) return 'usdc';
        if (Number(p.chainId) === 8453 && lc(p.usdc) !== BASE_USDC) return 'usdc address';
        const amt = BigInt('0x' + word(ap[0].data, 1));
        if (amt <= 0n || amt !== BigInt(p.total) || Math.abs(Number(amt) / 1e6 - Number(p.totalUsd)) > 0.005) return 'amount';
      } else {
        if (!Array.isArray(p.use) || p.use.length !== ap.length) return 'stock list';
        for (let i = 0; i < ap.length; i++) { const amt = BigInt('0x' + word(ap[i].data, 1)); if (amt <= 0n || amt !== BigInt(p.use[i].raw)) return 'stock amount'; }
      }
      return '';
    } catch (e) { return 'unreadable'; }
  }
  /** A cancel ticket may only be cancel(potId, ...) on the escrow this room's pot sits in. */
  function checkTicket(m) {
    try {
      if (!m || !isAddr(m.escrow) || !isHex(m.data) || m.data.length < 10 + 64 * 3) return false;
      if (sel(m.data) !== SEL.cancelV6 && sel(m.data) !== SEL.cancelV5) return false;
      const c = chainOf(S);
      if (c && c.escrow && lc(c.escrow) !== lc(m.escrow)) return false;
      if (BigInt('0x' + word(m.data, 0)) !== BigInt(m.potId)) return false;
      if (c && c.potId != null && BigInt(c.potId) !== BigInt(m.potId)) return false;
      return true;
    } catch (e) { return false; }
  }

  const CSS = `
.sjf-back{position:fixed;inset:0;z-index:27;display:none;align-items:flex-end;justify-content:center;padding:14px 12px calc(14px + env(safe-area-inset-bottom));background:rgba(26,8,34,.62);backdrop-filter:blur(2px);-webkit-backdrop-filter:blur(2px)}
.sjf-back.on{display:flex}
.sjf{width:min(440px,100%);max-height:calc(100dvh - 28px);overflow:auto;padding:22px 18px 18px;text-align:center;transform:rotate(-.6deg);animation:sjfin .32s cubic-bezier(.2,.9,.3,1.2)}
@keyframes sjfin{from{transform:translateY(40px) rotate(-.6deg);opacity:0}}
.sjf .sjf-k{display:inline-block;font-family:var(--ff);font-weight:700;font-size:13px;letter-spacing:.1em;color:#ffe9b8;padding:3px 12px;border-radius:99px;background:var(--fzl),var(--plum);outline:1.5px dashed rgba(246,207,106,.85);outline-offset:-3.5px}
.sjf h2{font-family:var(--ff);font-weight:700;font-size:30px;line-height:1.05;color:var(--red);margin:10px 0 4px;text-shadow:0 1px 0 rgba(255,255,255,.7),0 3px 0 #8f1c28}
.sjf .sjf-amt{font-family:var(--ff);font-weight:700;font-size:44px;line-height:1;color:var(--pine);margin:6px 0 2px;text-shadow:0 1px 0 rgba(255,255,255,.7),0 3px 0 #1c5c30}
.sjf .sjf-sm{font-size:14.5px;line-height:1.35;color:var(--muted);font-weight:800;margin:4px 6px 0}
.sjf .sjf-why{display:flex;gap:10px;align-items:center;text-align:left;margin:14px 0 4px;padding:10px 12px;border-radius:16px 13px 17px 14px;background:var(--fzd),rgba(44,138,74,.12);outline:1.5px dashed rgba(44,138,74,.55);outline-offset:-4px;font-size:14px;line-height:1.3;color:var(--ink);font-weight:800}
.sjf .sjf-why svg{flex:none}
.sjf .btn-felt{min-height:70px;font-size:23px;margin-top:14px;padding:0 14px;-webkit-appearance:none;appearance:none;touch-action:manipulation}
.sjf .btn-felt b{font-weight:700;text-shadow:0 2px 0 #7c1420}
.sjf .btn-felt small{display:block;font-family:"Nunito",system-ui,sans-serif;font-size:13px;font-weight:900;color:#ffe9d2;margin-top:2px}
.sjf .btn-felt.gold{color:var(--ink);background:var(--fzl),var(--fzd),var(--fzs),radial-gradient(120% 100% at 50% 0,rgba(255,255,255,.3),rgba(255,255,255,0) 62%),var(--honey);box-shadow:inset 0 3px 4px rgba(255,255,255,.5),inset 0 -8px 10px rgba(120,60,0,.28),0 0 1.5px 1px #b9792a,0 7px 0 #b06f1c,0 9px 2px rgba(20,4,30,.5),0 18px 22px rgba(20,4,30,.35)}
.sjf .btn-felt.gold::after{border-color:#fff3cf}.sjf .btn-felt.gold b{text-shadow:0 1px 0 rgba(255,255,255,.5)}.sjf .btn-felt.gold small{color:#5a2c12}
.sjf .btn-felt.plum{background:var(--fzl),var(--fzd),var(--fzs),var(--plum);box-shadow:inset 0 3px 4px rgba(255,255,255,.3),inset 0 -8px 10px rgba(20,4,30,.3),0 0 1.5px 1px #32143c,0 7px 0 #32143c,0 12px 16px rgba(20,4,30,.35)}
.sjf .btn-felt.plum::after{border-color:var(--gold)}.sjf .btn-felt.plum b{text-shadow:0 2px 0 #32143c}
.sjf .btn-felt[disabled]{filter:saturate(.4) brightness(.9);opacity:.75;pointer-events:none}
.sjf .sjf-or{display:flex;align-items:center;gap:10px;margin:18px 4px 0;font-family:var(--ff);font-weight:700;font-size:14px;letter-spacing:.1em;color:var(--muted)}
.sjf .sjf-or::before,.sjf .sjf-or::after{content:"";flex:1;border-top:2.5px dashed #d3b98f}
.sjf .sjf-spon{display:inline-block;margin-top:8px;font-size:12.5px;font-weight:900;color:#5a2c12;padding:3px 11px;border-radius:99px;background:var(--fzl),var(--fzd),var(--honey);outline:1.5px dashed #fff3cf;outline-offset:-3px}
.sjf .sjf-lk{display:block;width:100%;margin-top:12px;padding:12px;min-height:44px;border:0;background:none;cursor:pointer;font:inherit;font-weight:900;font-size:15px;color:var(--muted);text-decoration:underline dotted;text-underline-offset:4px}
.sjf .sjf-err{margin:12px 2px 0;color:var(--red2);font-weight:900;font-size:15px;line-height:1.3}
.sjf .sjf-prog{display:flex;flex-direction:column;gap:8px;margin:16px 4px 4px;text-align:left}
.sjf .sjf-st{display:flex;align-items:center;gap:10px;font-size:15.5px;font-weight:900;color:var(--muted)}
.sjf .sjf-st i{flex:none;width:26px;height:26px;border-radius:50%;display:grid;place-items:center;background:var(--fzd),#e8d6b2;outline:1.5px dashed #c4a678;outline-offset:-3px}
.sjf .sjf-st.is-on{color:var(--ink)}.sjf .sjf-st.is-on i{background:var(--fzl),var(--honey);outline-color:#fff3cf;animation:sjfp 1s ease-in-out infinite}
.sjf .sjf-st.is-ok{color:var(--pine)}.sjf .sjf-st.is-ok i{background:var(--fzl),var(--pine);outline-color:var(--gold)}
@keyframes sjfp{50%{transform:scale(1.15)}}
.sjf .sjf-sm a{color:var(--red2);font-weight:900;text-decoration:underline dotted;text-underline-offset:3px}
.sjf .sjf-dots i{display:inline-block;width:6px;height:6px;border-radius:50%;background:var(--red);margin:0 2px;animation:sjfd 1.2s infinite}
.sjf .sjf-dots i:nth-child(2){animation-delay:.2s}.sjf .sjf-dots i:nth-child(3){animation-delay:.4s}
@keyframes sjfd{40%{transform:translateY(-5px)}}
.sjf .sjf-el{display:flex;gap:11px;align-items:flex-start;text-align:left;margin:14px 0 2px;padding:12px;border-radius:15px 13px 16px 14px;background:var(--fzd),rgba(246,207,106,.3);outline:1.5px dashed #b9792a;outline-offset:-4px;font-size:15px;line-height:1.3;color:var(--ink);font-weight:900;cursor:pointer}
.sjf .sjf-el input{flex:none;width:26px;height:26px;margin:0;accent-color:#2c8a4a}
.sjf .sjf-real{margin:14px 0 0;padding:12px;border-radius:15px 13px 16px 14px;background:var(--fzd),rgba(200,50,62,.12);outline:1.5px dashed rgba(200,50,62,.6);outline-offset:-4px;font-size:15px;line-height:1.35;color:var(--ink);font-weight:900;text-align:left}
.sjf .sjf-real b{display:block;font-family:var(--ff);font-size:20px;color:var(--red);margin-bottom:3px}
.sjf .sjf-tg{display:flex;gap:4px;margin:12px 0 0;padding:4px;border-radius:99px;background:var(--fzd),#e8d6b2;outline:1.5px dashed #c4a678;outline-offset:-3px}
.sjf .sjf-tg button{flex:1;min-height:42px;padding:0 6px;border:0;border-radius:99px;background:none;cursor:pointer;font-family:var(--ff);font-weight:700;font-size:15.5px;line-height:1.1;color:var(--muted);-webkit-appearance:none;appearance:none;touch-action:manipulation}
.sjf .sjf-tg button.on{color:#ffe9b8;background:var(--fzl),var(--plum);outline:1.5px dashed rgba(246,207,106,.85);outline-offset:-3.5px;box-shadow:0 2px 0 #32143c}
.sjf .sjf-tg button[disabled]{opacity:.6;pointer-events:none}
.sjf .sjf-hold{margin:12px 0 2px;padding:9px 12px 8px;border-radius:16px 13px 17px 14px;background:var(--fzd),rgba(44,138,74,.12);outline:1.5px dashed rgba(44,138,74,.55);outline-offset:-4px;text-align:left}
.sjf .sjf-hold h3{display:flex;justify-content:space-between;gap:8px;margin:0 0 4px;font-family:var(--ff);font-weight:700;font-size:13px;letter-spacing:.08em;color:var(--pine)}
.sjf .sjf-hold .r{display:flex;align-items:baseline;gap:8px;padding:4px 0;font-size:15px;font-weight:900;color:var(--ink)}
.sjf .sjf-hold .r+.r{border-top:2px dashed rgba(44,138,74,.3)}
.sjf .sjf-hold .r b{flex:none;min-width:58px;font-family:var(--ff);font-size:17px}
.sjf .sjf-hold .r span{flex:1;min-width:0;color:var(--muted);font-size:13.5px;font-weight:800;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.sjf .sjf-hold .r em{flex:none;font-style:normal;font-family:var(--ff);font-size:17px;color:var(--pine)}
.sjf .sjf-hold .r.off b,.sjf .sjf-hold .r.off em{color:var(--muted)}
.sjf .sjf-ft{margin:14px 4px 0;font-size:12px;line-height:1.35;color:var(--muted);font-weight:800}
.sjf-tv .sjf-back{align-items:center}
.sjf-tv .sjf{width:min(560px,90vw);padding:28px 30px 24px}
.sjf-tv .sjf .sjf-tg button{font-size:19px;min-height:50px}.sjf-tv .sjf .sjf-hold .r{font-size:18px}.sjf-tv .sjf .sjf-hold .r b,.sjf-tv .sjf .sjf-hold .r em{font-size:21px}.sjf-tv .sjf .sjf-hold .r span{font-size:16px}
.sjf-tv .sjf h2{font-size:40px}.sjf-tv .sjf .sjf-amt{font-size:58px}`;

  const WALLET = '<svg width="34" height="34" viewBox="0 0 24 24" aria-hidden="true"><rect x="2.5" y="6" width="19" height="14" rx="3" fill="#fbf1d8" stroke="#3a1a45" stroke-width="1.8"/><path d="M5 6l10-3 1.5 3" fill="none" stroke="#3a1a45" stroke-width="1.8" stroke-linejoin="round"/><rect x="14.5" y="11" width="7" height="4.5" rx="2" fill="#f6cf6a" stroke="#3a1a45" stroke-width="1.6"/><circle cx="17" cy="13.25" r="1" fill="#3a1a45"/></svg>';
  const GIFT = '<svg width="34" height="34" viewBox="0 0 24 24" aria-hidden="true"><rect x="3.5" y="9.5" width="17" height="11" rx="1.5" fill="#fbf1d8" stroke="#3a1a45" stroke-width="1.6"/><rect x="2.5" y="6.5" width="19" height="4" rx="1.2" fill="#fff" stroke="#3a1a45" stroke-width="1.6"/><path d="M12 6.5v14" stroke="#f6cf6a" stroke-width="2.6"/><path d="M12 6.5C10 3 6.5 3.5 7.5 5.6 8.3 7 12 6.5 12 6.5Zm0 0c2-3.5 5.5-3 4.5-.9C15.7 7 12 6.5 12 6.5Z" fill="#f6cf6a" stroke="#3a1a45" stroke-width="1.4"/></svg>';
  const SHIELD = '<svg width="30" height="30" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2.5 4 5.5v6c0 5 3.4 8.6 8 10 4.6-1.4 8-5 8-10v-6l-8-3Z" fill="#f6cf6a" stroke="#3a1a45" stroke-width="1.8" stroke-linejoin="round"/><path d="m8.5 12 2.5 2.5 4.5-5" fill="none" stroke="#3a1a45" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  const TICK = '<svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true"><path d="m6 12.5 4 4 8-9" fill="none" stroke="#fff6e4" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  const DOTS = '<span class="sjf-dots"><i></i><i></i><i></i></span>';

  function mount() {
    if (root) return;
    const st = document.createElement('style'); st.textContent = CSS; document.head.appendChild(st);
    root = document.createElement('div'); root.className = 'sjf-back'; root.setAttribute('role', 'dialog'); root.setAttribute('aria-modal', 'true'); root.setAttribute('aria-label', 'Fund the pot');
    document.body.appendChild(root);
    if (O.kind === 'tv') document.body.classList.add('sjf-tv');
    root.addEventListener('click', onClick);
  }
  const chainOf = s => s && s.host && typeof s.host.chain === 'object' ? s.host.chain : null;
  const step = s => { const c = chainOf(s); return s && s.phase === 'lobby' && c && STEPS.includes(c.status) ? c.status : null; };

  function htmlMain() {
    const c = chainOf(S), st = step(S), ni = NETI(), net = esc((c && c.name) || 'Base');
    const tok = modeOf() === 'tokens', pOk = !!(plan && !plan.pending && (plan.mode || 'usdc') === modeOf()); // plan built for this mode
    const total = pOk ? plan.totalUsd : (S && S.host ? S.host.total : 0), n = (+(plan ? plan.gifts : (S && S.host ? S.host.giftCount : 0))) | 0;
    const err = localErr || (c && c.err) || '';
    const ok = elig || !!ni.hostEligible;
    const KICK = tok ? 'REAL STOCK POT' : 'REAL MONEY POT';
    const head = `<span class="sjf-k">${KICK}</span><h2>Fund the pot</h2><div class="sjf-amt">${usd(total)}</div><div class="sjf-sm">${tok ? `${n} wrapped gifts on ${net}, filled with stock from your wallet` : `${n} wrapped gifts of real stock tokens on ${net}, paid in USDC`}</div>`;
    const tgl = ni.tokens ? `<div class="sjf-tg" role="group" aria-label="How to fund the pot"><button data-f="mode-usdc" class="${tok ? '' : 'on'}" aria-pressed="${!tok}"${busy ? ' disabled' : ''}>Pay with USDC</button><button data-f="mode-tokens" class="${tok ? 'on' : ''}" aria-pressed="${tok}"${busy ? ' disabled' : ''}>Use stock I own</button></div>` : '';
    // the wallet's stock (tokens mode): ticker, shares, about $ value. Rows the pot does not use are dimmed.
    const used = pOk && plan.use ? plan.use : null;
    const holdH = tok && hold && hold.list && hold.list.length && (!c.hostAddr || String(hold.address).toLowerCase() === String(c.hostAddr).toLowerCase())
      ? `<div class="sjf-hold"><h3><span>IN WALLET ${esc(short(hold.address))}</span><span>WORTH ABOUT</span></h3>${hold.list.map(x => `<div class="r${used && !used.some(u => u.ticker === x.ticker) ? ' off' : ''}"><b>${esc(x.ticker)}</b><span>${esc(fmtSh(x.shares))} shares</span><em>${usd(x.usd)}</em></div>`).join('')}</div>` : '';
    const errH = err ? `<div class="sjf-err" role="alert">${esc(err)}</div>` : '';
    const foot = `<div class="sjf-ft">${ni.marketOpen === false || (plan && plan.marketOpen === false) ? 'The US market is closed. Prices may differ from the last close.<br>' : ''}${esc(ni.footer || MFOOT)}</div>`;
    const back = `<button class="sjf-lk" data-f="cancel">Back to the lobby</button>`;
    const prog = (k) => { const L = [['connect', 'Connect your wallet'], ['top', tok ? 'We check your stock on Base' : 'We check your USDC on Base'], ['send', tok ? 'Your wallet sends the stock to the escrow' : 'Your wallet sends the pot to the escrow'], ['land', 'The pot lands and the swap begins']];
      const at = { connect: 0, top: 1, send: 2, land: 3 }[k];
      return `<div class="sjf-prog">${L.map(([id, t], i) => `<div class="sjf-st${i < at ? ' is-ok' : i === at ? ' is-on' : ''}"><i>${i < at ? TICK : ''}</i><span>${t}</span></div>`).join('')}</div>`; };
    if (st === 'planning') return `<span class="sjf-k">${KICK}</span><h2>Wrapping the gifts</h2><div class="sjf-sm">Checking live prices and sealing the boxes ${DOTS}</div>`;
    if (st === 'awaiting') {
      const b = busy === 'connect', off = b || !ok ? ' disabled' : '';
      return head + tgl + (holdH ? '' : `<div class="sjf-why">${SHIELD}<span>${tok ? 'Gifts are filled with stock you already own. No USDC, no swap. They sit in the escrow, never with Stockjack. Unopened gifts come back to you.' : 'You fund it from your own wallet with real USDC. Gifts sit in the escrow, never with Stockjack. Unopened gifts come back to you.'}</span></div>`) + `
        ${holdH}${holdH ? errH : ''}
        <label class="sjf-el"><input type="checkbox" data-f="elig"${ok ? ' checked' : ''}><span>${esc(ni.eligibleText || ELIG)}</span></label>
        <button class="btn-felt gold" data-f="ba"${off}>${WALLET}<span><b>${b && walletKind === 'ba' ? 'CONNECTING...' : holdH ? 'CHECK AGAIN' : 'CONNECT WALLET'}</b><small>${ok ? (tok ? 'Base Account with a passkey. Needs stock and a little ETH on Base' : 'Base Account with a passkey. Needs USDC and a little ETH on Base') : 'Tick the box above first'}</small></span></button>
        ${injected() ? `<button class="btn-felt plum" data-f="inj"${off}>${WALLET}<span><b>${b && walletKind === 'inj' ? 'CONNECTING...' : 'BROWSER WALLET'}</b><small>Use the wallet in this browser</small></span></button>` : ''}
        ${holdH ? '' : errH}${back}${foot}`;
    }
    if (st === 'preparing') return head + prog('top') + `<div class="sjf-sm">Checking the ${tok ? 'stock' : 'USDC'} in <b>${esc(short(c.hostAddr))}</b> ${DOTS}</div>` + errH + foot;
    if (st === 'ready' && tok) {
      const mine = addr && c.hostAddr && addr.toLowerCase() === c.hostAddr.toLowerCase() && prov, b = busy === 'send';
      if (!pOk || !used) return head + prog('top') + `<div class="sjf-sm">Wrapping your stock ${DOTS}</div>` + errH + back + foot;
      const sum = `<div class="sjf-sm">${n} gifts: <b>${andList(used.map(u => `${(+u.gifts) | 0} of ${esc(u.ticker)} (${usd(u.usd)})`))}</b>.${plan.trimmed ? ` Trimmed to ${usd(total)} to stay under the ${usd(ni.caps ? ni.caps.maxPot : 25)} cap.` : ''}</div>`;
      if (mine && (confirmOn || b)) return head + `<div class="sjf-real" role="alert"><b>This uses real stock</b>${andList(used.map(u => `${esc(fmtSh(u.shares))} ${esc(u.symbol)}`))} (about ${usd(total)}) leave your wallet as ${n} gifts. Claimed gifts belong to the players. Your wallet approves exactly these amounts, nothing more.</div>
        <button class="btn-felt gold" data-f="send"${b ? ' disabled' : ''}>${GIFT}<span><b>${b ? 'CHECK YOUR WALLET' : 'YES, SEND MY STOCK'}</b><small>Approve and send in one go</small></span></button>
        ${errH}<button class="sjf-lk" data-f="unconfirm">Not yet</button>${foot}`;
      return head + tgl + holdH + sum + `
        ${mine ? `<button class="btn-felt gold" data-f="confirm">${GIFT}<span><b>FUND THE POT</b><small>About ${usd(total)} of stock from your wallet</small></span></button>`
          : `<button class="btn-felt gold" data-f="ba">${WALLET}<span><b>RECONNECT WALLET</b><small>Base Account, then send the pot</small></span></button>${injected() ? `<button class="btn-felt plum" data-f="inj">${WALLET}<span><b>BROWSER WALLET</b><small>Use the wallet in this browser</small></span></button>` : ''}`}
        ${errH}${back}${foot}`;
    }
    if (st === 'ready') {
      const mine = addr && c.hostAddr && addr.toLowerCase() === c.hostAddr.toLowerCase() && prov;
      const b = busy === 'send', bal = c.hostUsdc != null ? usd(Math.floor(+c.hostUsdc * 100) / 100) : '';
      const balH = `<div class="sjf-sm">Wallet <b>${esc(short(c.hostAddr))}</b>${bal ? ` holds <b>${bal} USDC</b> on Base.` : ' is ready.'}</div>`;
      if (mine && (confirmOn || b)) return head + prog('send') + balH + `<div class="sjf-real" role="alert"><b>This uses real money</b>${usd(total)} of real USDC leaves your wallet and buys real stock tokens for ${n} gifts. Claimed gifts belong to the players. Your wallet approves exactly ${usd(total)}, nothing more.</div>
        <button class="btn-felt gold" data-f="send"${b ? ' disabled' : ''}>${GIFT}<span><b>${b ? 'CHECK YOUR WALLET' : 'YES, SEND ' + usd(total)}</b><small>Approve and send in one go</small></span></button>
        ${errH}<button class="sjf-lk" data-f="unconfirm">Not yet</button>${foot}`;
      return head + tgl + prog('send') + balH + `
        ${mine ? `<button class="btn-felt gold" data-f="confirm">${GIFT}<span><b>FUND THE POT</b><small>${usd(total)} of real USDC from your wallet</small></span></button>`
          : `<button class="btn-felt gold" data-f="ba">${WALLET}<span><b>RECONNECT WALLET</b><small>Base Account, then send the pot</small></span></button>${injected() ? `<button class="btn-felt plum" data-f="inj">${WALLET}<span><b>BROWSER WALLET</b><small>Use the wallet in this browser</small></span></button>` : ''}`}
        ${errH}${back}${foot}`;
    }
    if (st === 'confirming') {
      const u = httpsUrl((c && c.fundUrl) || txLink);
      return head + prog('land') + `<div class="sjf-sm">Waiting for ${net} to confirm ${DOTS}${u ? `<br><a href="${esc(u)}" target="_blank" rel="noopener">See the transaction</a>` : ''}</div>` + errH + `<button class="sjf-lk" data-f="cancel">Stuck? Back to the lobby</button>` + foot;
    }
    return '';
  }
  function html() {
    if (MN()) return htmlMain();
    const c = chainOf(S), st = step(S), total = plan ? plan.totalUsd : (S && S.host ? S.host.total : 0), n = (+(plan ? plan.gifts : (S && S.host ? S.host.giftCount : 0))) | 0, net = esc((c && c.name) || 'Base Sepolia');
    const err = localErr || (c && c.err) || '';
    const head = `<span class="sjf-k">TESTNET POT</span><h2>Fund the pot</h2><div class="sjf-amt">${usd(total)}</div><div class="sjf-sm">${n} wrapped gifts of test stock on ${net}</div>`;
    const errH = err ? `<div class="sjf-err" role="alert">${esc(err)}</div>` : '';
    const prog = (k) => { const L = [['connect', 'Connect your wallet'], ['top', 'Free test USDC and gas land in your wallet'], ['send', 'Your wallet sends the pot to the escrow'], ['land', 'The pot lands and the swap begins']];
      const at = { connect: 0, top: 1, send: 2, land: 3 }[k];
      return `<div class="sjf-prog">${L.map(([id, t], i) => `<div class="sjf-st${i < at ? ' is-ok' : i === at ? ' is-on' : ''}"><i>${i < at ? TICK : ''}</i><span>${t}</span></div>`).join('')}</div>`; };
    if (st === 'planning') return `<span class="sjf-k">TESTNET POT</span><h2>Wrapping the gifts</h2><div class="sjf-sm">Picking the stocks and sealing the boxes ${DOTS}</div>`;
    if (st === 'awaiting') {
      const b = busy === 'connect';
      return head + `<div class="sjf-why">${SHIELD}<span>You fund it from your own wallet. Gifts sit in the escrow, never with Stockjack. Unopened gifts come back to you.</span></div>
        <button class="btn-felt gold" data-f="ba"${b ? ' disabled' : ''}>${WALLET}<span><b>${b && walletKind === 'ba' ? 'CONNECTING...' : 'CONNECT WALLET'}</b><small>Base Account with a passkey. Free test USDC and gas included</small></span></button>
        ${injected() ? `<button class="btn-felt plum" data-f="inj"${b ? ' disabled' : ''}>${WALLET}<span><b>${b && walletKind === 'inj' ? 'CONNECTING...' : 'BROWSER WALLET'}</b><small>Use the wallet in this browser</small></span></button>` : ''}
        ${errH}
        <div class="sjf-or">OR</div>
        <button class="btn-felt" data-f="sponsor"${b ? ' disabled' : ''}>${GIFT}<span><b>USE A DEMO POT</b><small>Sponsored by Stockjack on testnet</small></span></button>
        <button class="sjf-lk" data-f="cancel">Back to the lobby</button>`;
    }
    if (st === 'preparing') return head + prog('top') + `<div class="sjf-sm">Sending test USDC and a little gas to <b>${esc(short(c.hostAddr))}</b> ${DOTS}</div>` + errH;
    if (st === 'ready') {
      const mine = addr && c.hostAddr && addr.toLowerCase() === c.hostAddr.toLowerCase() && prov;
      const b = busy === 'send';
      return head + prog('send') + `<div class="sjf-sm">Wallet <b>${esc(short(c.hostAddr))}</b> is topped up and ready.</div>
        ${mine ? `<button class="btn-felt gold" data-f="send"${b ? ' disabled' : ''}>${GIFT}<span><b>${b ? 'CHECK YOUR WALLET' : 'FUND THE POT'}</b><small>Approve and send ${usd(total)} in one go</small></span></button>`
          : `<button class="btn-felt gold" data-f="ba">${WALLET}<span><b>RECONNECT WALLET</b><small>Base Account, then send the pot</small></span></button>${injected() ? `<button class="btn-felt plum" data-f="inj">${WALLET}<span><b>BROWSER WALLET</b><small>Use the wallet in this browser</small></span></button>` : ''}`}
        ${errH}
        <div class="sjf-or">OR</div>
        <button class="btn-felt" data-f="sponsor"${b ? ' disabled' : ''}>${GIFT}<span><b>USE A DEMO POT</b><small>Sponsored by Stockjack on testnet</small></span></button>
        <button class="sjf-lk" data-f="cancel">Back to the lobby</button>`;
    }
    if (st === 'confirming') {
      const u = httpsUrl((c && c.fundUrl) || txLink);
      return head + prog('land') + `<div class="sjf-sm">Waiting for ${net} to confirm ${DOTS}${u ? `<br><a href="${esc(u)}" target="_blank" rel="noopener">See the transaction</a>` : ''}</div>` + errH + `<button class="sjf-lk" data-f="cancel">Stuck? Back to the lobby</button>`;
    }
    return '';
  }
  function render() {
    if (!root) return;
    const on = !!step(S) && O.isHost();
    root.classList.toggle('on', on);
    if (!on) { if (lastHtml) { root.innerHTML = ''; lastHtml = ''; } return; }
    const h = `<div class="sjf stk">${html()}</div>`;
    if (h !== lastHtml) { root.innerHTML = h; lastHtml = h; }
  }

  /* ---------------- wallets ---------------- */
  async function loadBA(chainId) {
    if (O.loadBA) { try { return await O.loadBA(chainId); } catch (e) { } }
    const m = await import(BA_URL);
    return m.createBaseAccountSDK({ appName: 'Stockjack', appChainIds: [chainId || 84532] }).getProvider();
  }
  async function switchChain(p) {
    if (!plan) return;
    try { const cur = await p.request({ method: 'eth_chainId' }); if (String(cur).toLowerCase() === plan.chainHex) return; } catch (e) { }
    try { await p.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: plan.chainHex }] }); }
    catch (e) {
      if (e && (e.code === 4902 || /unrecognized|not added|unknown chain/i.test(e.message || '')))
        await p.request({ method: 'wallet_addEthereumChain', params: [{ chainId: plan.chainHex, chainName: plan.chainName, nativeCurrency: { name: 'ETH', symbol: 'ETH', decimals: 18 }, rpcUrls: [plan.chainHex === '0x2105' ? 'https://mainnet.base.org' : plan.rpc], blockExplorerUrls: httpsUrl(plan.explorer) ? [plan.explorer] : [] }] });
      else throw e;
    }
  }
  async function connect(kind) {
    if (busy) return;
    busy = 'connect'; walletKind = kind; localErr = ''; render(); lastHtml = ''; render();
    try {
      const mn = MN();
      if (mn && !(elig || NETI().hostEligible)) throw new Error('Tick the box first.');
      const p = kind === 'inj' ? window.ethereum : await loadBA((plan && plan.chainId) || (mn ? 8453 : undefined));
      const accs = await p.request({ method: 'eth_requestAccounts' });
      const a = accs && accs[0];
      if (!a) throw new Error('No account came back. Try again.');
      if (kind === 'inj') await switchChain(p);
      prov = p; addr = a;
      O.send(mn ? { t: 'fundAddr', address: a, eligible: true } : { t: 'fundAddr', address: a });
    } catch (e) {
      localErr = e && e.code === 4001 ? 'No worries. Tap again when you are ready.' : kind === 'ba' ? (MN() ? 'The wallet did not open. Try again.' : 'The wallet did not open. Try again or use a demo pot.') : (e && e.message ? String(e.message).slice(0, 140) : 'The wallet did not connect.');
    }
    busy = ''; lastHtml = ''; render();
  }
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  async function receipt(h, ms = 120000) {
    const t = Date.now();
    while (Date.now() - t < ms) { try { const r = await prov.request({ method: 'eth_getTransactionReceipt', params: [h] }); if (r) return r; } catch (e) { } await sleep(1500); }
    return null;
  }
  // Base Builder Code bc_dqo2e4c9 as an ERC-8021 suffix (ox Attribution.toDataSuffix). Appended after checkPlan, contracts ignore it.
  const BC_SUFFIX = '62635f64716f32653463390b0080218021802180218021802180218021';
  const bc = d => (d || '0x') + BC_SUFFIX;
  const unsupported = e => e && (e.code === 4200 || e.code === -32601 || e.code === 4100 && /method/i.test(e.message || '') || /not supported|unsupported|does not exist|not found|unknown method|wallet_sendCalls/i.test(e.message || ''));
  async function sendCalls() {
    if (busy || !plan || !prov || !addr) return;
    if (plan.pending || !plan.calls || !plan.calls.length || (plan.mainnet && (plan.mode || 'usdc') !== modeOf())) { localErr = 'The pot is not ready yet. Try again.'; lastHtml = ''; render(); return; }
    busy = 'send'; localErr = ''; lastHtml = ''; render();
    if (plan.mainnet && Date.now() > planAt + (plan.ttlMs || 0) - 20000) { // stale prices: ask for a fresh plan first
      const fresh = new Promise(r => { planWait = r; setTimeout(() => r(false), 20000); });
      O.send({ t: 'fundReplan' });
      if (!(await fresh)) { planWait = null; busy = ''; localErr = localErr || 'Could not refresh the prices. Try again.'; lastHtml = ''; render(); return; }
    }
    { const bad = checkPlan(plan); // after a re-quote too: this is the plan the wallet gets
      if (bad) { busy = ''; localErr = 'The pot request does not look right (' + bad + '). Nothing was sent. Reload the page and try again.'; lastHtml = ''; render(); return; } }
    const calls = plan.calls.map(c => ({ to: c.to, data: c.data, value: '0x0' }));
    try {
      if (walletKind === 'inj') await switchChain(prov);
      let batched = false;
      try {
        const res = await prov.request({ method: 'wallet_sendCalls', params: [{ version: '2.0.0', chainId: plan.chainHex, from: addr, atomicRequired: true, calls, capabilities: { dataSuffix: { value: '0x' + BC_SUFFIX, optional: true } } }] });
        batched = true;
        O.send({ t: 'fundSent' });
        const id = res && (res.id || res);
        pollCalls(id);
      } catch (e) {
        if (e && e.code === 4001) throw e;
        if (!unsupported(e)) throw e;
      }
      if (!batched) { // plain transactions: each approve (one per token), wait, then the pot call (always the last one)
        const pc = plan.calls, last = pc[pc.length - 1];
        for (const a of pc.slice(0, -1)) {
          const h1 = await prov.request({ method: 'eth_sendTransaction', params: [{ from: addr, to: a.to, data: bc(a.data), value: '0x0' }] });
          const r1 = await receipt(h1);
          if (!r1 || (r1.status && r1.status !== '0x1' && r1.status !== 1 && r1.status !== 'success')) throw new Error('The approve step failed. Try again.');
        }
        const h2 = await prov.request({ method: 'eth_sendTransaction', params: [Object.assign({ from: addr, to: last.to, data: bc(last.data), value: '0x0' }, /^0x[0-9a-fA-F]{1,6}$/.test(last.gas || '') ? { gas: last.gas } : {})] });
        txLink = plan.explorer ? plan.explorer + '/tx/' + h2 : '';
        O.send({ t: 'fundSent', tx: h2 });
      }
    } catch (e) {
      localErr = e && e.code === 4001 ? 'No worries. Tap Fund the pot when you are ready.' : (e && e.message ? String(e.message).replace(/[;\u2013\u2014]/g, ',').slice(0, 160) : 'The wallet did not send it. Try again.');
    }
    busy = ''; lastHtml = ''; render();
  }
  async function pollCalls(id) {
    if (!id || typeof id !== 'string') return;
    for (let i = 0; i < 60; i++) {
      await sleep(2000);
      try {
        const r = await prov.request({ method: 'wallet_getCallsStatus', params: [id] });
        const rc = r && r.receipts && r.receipts[r.receipts.length - 1];
        const h = rc && (rc.transactionHash || (rc.receipt && rc.receipt.transactionHash));
        if (h) { txLink = plan && plan.explorer ? plan.explorer + '/tx/' + h : ''; O.send({ t: 'fundSent', tx: h }); return; }
        if (r && (r.status === 400 || r.status === 500 || r.status === 'FAILED')) { localErr = 'The wallet could not send the pot. Try again.'; lastHtml = ''; render(); return; }
      } catch (e) { return; }
    }
  }

  function onClick(e) {
    const b = e.target.closest('[data-f]'); if (!b || b.disabled) return;
    const f = b.dataset.f;
    if (f === 'elig') { elig = !!b.checked; localErr = ''; O.send({ t: 'fundEligible', eligible: elig }); lastHtml = ''; render(); return; }
    if (f === 'mode-usdc' || f === 'mode-tokens') { const m = f.slice(5); if (m !== modeOf() && !busy) { confirmOn = false; localErr = ''; O.send({ t: 'fundMode', mode: m }); } return; }
    if (f === 'confirm' || f === 'unconfirm') { confirmOn = f === 'confirm'; localErr = ''; lastHtml = ''; render(); return; }
    if (f === 'ba' || f === 'inj') connect(f);
    else if (f === 'send') sendCalls();
    else if (f === 'sponsor') { localErr = ''; O.send({ t: 'fundSponsor' }); }
    else if (f === 'cancel') { localErr = ''; O.send({ t: 'fundCancel' }); }
  }

  /* ---------------- host cancel of a funded game (refund) ---------------- */
  async function abort() {
    if (cancelBusy) return; cancelBusy = true;
    O.send({ t: 'abort' });
    setTimeout(() => { cancelBusy = false; }, 4000);
  }
  async function onCancelTicket(m) {
    if (!checkTicket(m)) { O.toast('The refund request does not look right. Nothing was sent. Reload the page and try again.'); cancelBusy = false; return; }
    try {
      if (!prov) { prov = walletKind === 'inj' && injected() ? window.ethereum : await loadBA(m.chainId); const a = await prov.request({ method: 'eth_requestAccounts' }); addr = a && a[0]; }
      if (walletKind === 'inj' && m.chainId) { // a browser wallet may sit on another network: the refund must go to the pot's chain
        const hex = '0x' + Number(m.chainId).toString(16); let cur = null; try { cur = String(await prov.request({ method: 'eth_chainId' })).toLowerCase(); } catch (e) { }
        if (cur !== hex) await prov.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: hex }] });
      }
      const h = await prov.request({ method: 'eth_sendTransaction', params: [{ from: addr, to: m.escrow, data: bc(m.data), value: '0x0' }] });
      O.send({ t: 'abortSent', tx: h }); O.toast('Refund sent. Back to the lobby soon.');
    } catch (e) { O.toast(e && e.code === 4001 ? 'Refund not sent yet. This game is cancelled, send the refund to get your pot back.' : 'The refund did not go through. Try again.'); }
    cancelBusy = false;
  }

  window.SJFund = {
    init(o) { O = Object.assign(O, o || {}); mount(); render(); },
    onState(s) { S = s; if (!step(s)) { busy = ''; localErr = ''; elig = false; confirmOn = false; hold = null; if (s && s.phase !== 'lobby') plan = null; } render(); },
    onMsg(m) {
      if (!m) return false;
      if (m.t === 'fundPlan') { plan = m; planAt = Date.now(); if (planWait) { const r = planWait; planWait = null; r(true); } lastHtml = ''; render(); return true; }
      if (m.t === 'fundHoldings') { hold = m; lastHtml = ''; render(); return true; }
      if (m.t === 'fundReady') { localErr = ''; lastHtml = ''; render(); return true; }
      if (m.t === 'cancelTicket') { onCancelTicket(m); return true; }
      if (m.t === 'error' && !m.fatal && step(S) && O.isHost()) { localErr = m.err; if (planWait) { const r = planWait; planWait = null; r(false); } busy = ''; lastHtml = ''; render(); return true; }
      return false;
    },
    abort, get open() { return !!(root && root.classList.contains('on')); },
    _debug: () => ({ plan, addr, walletKind, busy, localErr, hold, mode: modeOf() }),
    _check: checkPlan, _checkTicket: checkTicket,
    /* tests: pretend a wallet (EIP-1193 provider) is connected */
    _useProvider(p, a, kind = 'inj') { prov = p; addr = a; walletKind = kind; },
  };
})();

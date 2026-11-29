import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { ReactFlow, Background, BaseEdge, Controls, EdgeLabelRenderer, getSmoothStepPath, Handle, Position, useNodesState, useStore, type Edge, type EdgeProps, type Node, type NodeProps, type ReactFlowInstance } from '@xyflow/react'
import { AlertTriangle, ArrowDownRight, ArrowUpRight, Bell, BellOff, BellRing, Cable, ChevronRight, Clock3, Cloud, List, LogOut, Map as MapIcon, MapPin, MousePointerClick, Network, PanelLeftClose, PanelLeftOpen, PanelRightClose, PanelRightOpen, Pencil, Plus, RefreshCw, Search, Send, Server, Trash2, X } from 'lucide-react'
import { Area, AreaChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts'
import '@xyflow/react/dist/style.css'
import { arrangeMap } from './layout'
import { DeviceIcon, TopologyMark, deviceKind } from './icons'
import { api, type Alarm, type AlertSettings, type Maintenance, type MaintenanceWindow, type Candidate, type DismissedCandidate, type Device, type Interface, type Point, type Topology } from './api'

type Selection = { kind: 'device' | 'link'; id: number } | null
type ExternalTraffic = { inbound: number | null; outbound: number | null; capacity: number }
type NetworkNode = Node<{ device: Device; traffic: { rx: number; tx: number } | null; external?: ExternalTraffic }>

function formatRate(value: number | null | undefined) {
  if (value == null || !Number.isFinite(value)) return '–'
  const units = ['bit/s', 'kbit/s', 'Mbit/s', 'Gbit/s', 'Tbit/s']
  let n = value, unit = 0
  while (n >= 1000 && unit < units.length - 1) { n /= 1000; unit++ }
  return `${n >= 100 ? n.toFixed(0) : n >= 10 ? n.toFixed(1) : n.toFixed(2)} ${units[unit]}`
}
function formatTime(value: number | null | undefined) { return value ? new Date(value * 1000).toLocaleString('sv-SE') : 'Ingen mätning' }
const isServer = (device: Device | undefined) => device?.os === 'external' && device.kind === 'server'
function externalLabel(device: Device) { return isServer(device) ? 'Server utan SNMP' : 'Extern operatör' }
function addressLabel(device: Device | undefined) { if (device?.os === 'external') return externalLabel(device); return device && device.resolved && device.resolved !== device.address ? `${device.address} (${device.resolved})` : device?.address }

// Load bands of 20 %. The lowest band is deliberately muted: a healthy network should look calm,
// and colour should only draw the eye as a link fills up.
const loadBands = [
  { max: 20, color: 'oklch(56% .04 175)', label: '0–20 %' },
  { max: 40, color: 'oklch(74% .12 170)', label: '21–40 %' },
  { max: 60, color: 'oklch(84% .15 100)', label: '41–60 %' },
  { max: 80, color: 'oklch(75% .17 58)', label: '61–80 %' },
  { max: Infinity, color: 'oklch(66% .21 27)', label: '81–100 %' },
]
const noDataColor = 'oklch(42% .012 165)', downColor = 'oklch(62% .19 27)', selectColor = 'oklch(92% .03 200)'
const chartIn = 'oklch(80% .09 225)', chartOut = 'oklch(82% .1 78)'
function loadColor(load: number | null) { return load == null ? noDataColor : loadBands.find(b => Math.round(load) <= b.max)!.color }

function NetworkDevice({ data, selected }: NodeProps<NetworkNode>) {
  const { device, traffic, external } = data
  const server = isServer(device)
  const offline = device.status === 'offline'
  return <div className={`node node-${device.os} ${offline ? 'is-offline' : ''} ${selected ? 'is-selected' : ''}`}>
    <Handle type="target" position={Position.Top} className="flow-handle" />
    <div className="node-head">
      <span className="node-icon"><DeviceIcon device={device} size={17}/>{device.os !== 'external' && <span className={`status-dot ${device.status}`}/>}</span>
      <strong title={device.name}>{device.name}</strong>
      {device.maintenanceUntil > 0 && <span className="node-maintenance" title={`Underhåll till ${new Date(device.maintenanceUntil * 1000).toLocaleTimeString('sv-SE', { hour: '2-digit', minute: '2-digit' })}`}><BellOff size={12}/></span>}
    </div>
    <div className="node-meta"><span>{deviceKind(device)}</span>{external ? external.capacity > 0 && <span>{server ? 'nätkort' : 'avtal'} {formatRate(external.capacity)}</span> : <span className="mono" title={addressLabel(device)}>{device.address}</span>}</div>
    {device.location && <div className="node-location" title={device.location}><MapPin size={11}/><span>{device.location}</span></div>}
    <div className={`node-rate ${!offline ? 'node-rate-split' : ''}`}>{offline ? <span className="node-fault"><AlertTriangle size={12}/> Svarar inte</span> : external
      ? server
        ? <><span title="Till servern">↓ {formatRate(external.outbound)}</span><span title="Från servern">↑ {formatRate(external.inbound)}</span></>
        : <><span title="In till nätet">↓ {formatRate(external.inbound)}</span><span title="Ut från nätet">↑ {formatRate(external.outbound)}</span></>
      : <><span title="Mottaget på alla portar">↓ {formatRate(traffic?.rx ?? null)}</span><span title="Skickat på alla portar">↑ {formatRate(traffic?.tx ?? null)}</span></>}</div>
    <Handle type="source" position={Position.Bottom} className="flow-handle" />
  </div>
}
const nodeTypes = { networkDevice: NetworkDevice }

type TrafficEdge = Edge<{ down: number | null; up: number | null; load: number | null; linkUp: boolean; labelAtSource: boolean }, 'traffic'>
// The rate chip sits at the lower end of the link, just above the device it leads to. Links from
// one device share the horizontal segment, but each has its own vertical segment there. When
// several links end in the same device (clouds above a router), the chip moves to the upper end.
// When zoomed out, chips are scaled up (up to 2x) so the rates stay readable.
// Lets a rate chip select its link, so the whole chip is a target and not just the thin line.
const SelectLink = createContext<(id: number) => void>(() => {})
function TrafficEdgeView({ id, sourceX, sourceY, sourcePosition, targetX, targetY, targetPosition, style, data, selected }: EdgeProps<TrafficEdge>) {
  const [path] = getSmoothStepPath({ sourceX, sourceY, sourcePosition, targetX, targetY, targetPosition })
  const scale = useStore(s => Math.min(2, Math.max(1, 1 / s.transform[2])))
  const selectLink = useContext(SelectLink)
  const load = data?.load ?? null
  const place = data?.labelAtSource
    ? { transform: `translate(-50%, 0) translate(${sourceX}px, ${sourceY + 10}px) scale(${scale})`, transformOrigin: '50% 0' }
    : { transform: `translate(-50%, -100%) translate(${targetX}px, ${targetY - 10}px) scale(${scale})`, transformOrigin: '50% 100%' }
  return <><BaseEdge id={id} path={path} style={style}/>
    <EdgeLabelRenderer><button type="button" className={`edge-chip ${selected ? 'is-selected' : ''} ${data?.linkUp ? '' : 'is-down'}`} style={place} aria-pressed={selected} aria-label={`Visa länk #${id}`} onClick={() => selectLink(Number(id))}>
      {data?.linkUp ? <>
        <span className="edge-rate" title="Mot enheten nedanför">↓ {formatRate(data.down)}</span>
        <span className="edge-rate" title="Mot enheten ovanför">↑ {formatRate(data.up)}</span>
        {load != null && <span className="edge-load" title={`${Math.round(load)} % av länkens kapacitet`}><span className="meter"><i style={{ width: `${Math.min(100, Math.max(3, load))}%`, background: loadColor(load) }}/></span>{Math.round(load)} %</span>}
      </> : <span className="edge-fault">Nere</span>}
    </button></EdgeLabelRenderer></>
}
const edgeTypes = { traffic: TrafficEdgeView }

// Traffic of a cloud or server, from the real ports linked to it: inbound is what our side receives.
function externalTraffic(topology: Topology, device: Device): ExternalTraffic {
  const port = topology.interfaces.find(i => i.deviceId === device.id)
  let inbound: number | null = null, outbound: number | null = null
  for (const link of topology.links) {
    const peerId = link.aInterfaceId === port?.id ? link.bInterfaceId : link.bInterfaceId === port?.id ? link.aInterfaceId : null
    const peer = peerId == null ? undefined : topology.interfaces.find(i => i.id === peerId)
    if (!peer?.lastSample || topology.serverTime - peer.lastSample > 45 || peer.rxBps == null || peer.txBps == null) continue
    inbound = (inbound ?? 0) + peer.rxBps
    outbound = (outbound ?? 0) + peer.txBps
  }
  return { inbound, outbound, capacity: port?.speedBps || 0 }
}

function FormTitle({ title, onCancel }: { title: string; onCancel: () => void }) {
  return <div className="form-title"><strong>{title}</strong><button type="button" className="icon-button" onClick={onCancel} aria-label="Stäng"><X size={16}/></button></div>
}

function ExternalForm({ kind, device, capacity, onDone, onCancel }: { kind: 'cloud' | 'server'; device?: Device; capacity?: number; onDone: () => void; onCancel: () => void }) {
  const [name, setName] = useState(device?.name || ''), [mbit, setMbit] = useState(capacity ? String(capacity / 1e6) : ''), [error, setError] = useState(''), [busy, setBusy] = useState(false)
  const server = kind === 'server', noun = server ? 'server' : 'moln'
  async function submit(event: FormEvent) {
    event.preventDefault(); setBusy(true); setError('')
    const body = JSON.stringify({ name, kind, capacityBps: mbit.trim() ? Math.round(Number(mbit) * 1e6) : 0 })
    try { await api(device ? `/externals/${device.id}` : '/externals', { method: device ? 'PATCH' : 'POST', body }); onDone() }
    catch (e) { setError((e as Error).message) } finally { setBusy(false) }
  }
  return <form className="inline-form" onSubmit={submit}><FormTitle title={device ? `Redigera ${noun}` : server ? 'Ny server' : 'Nytt moln'} onCancel={onCancel}/>
    <label>{server ? 'Namn' : 'Operatör'}<input value={name} onChange={e => setName(e.target.value)} placeholder={server ? 'T.ex. fil-01 eller backup' : 'T.ex. Arelion, Telia eller IX-namn'} maxLength={64} required /></label>
    <label>{server ? 'Nätkortets hastighet' : 'Avtalad kapacitet'}, Mbit/s (valfritt)<input value={mbit} onChange={e => setMbit(e.target.value)} type="number" min={0} step="any" inputMode="decimal" placeholder="Tomt = portens hastighet" /></label>
    {!device && <p className="muted">{server ? 'Koppla sedan servern till switchporten med Ny länk. Trafiken mäts på switchporten.' : 'Koppla sedan molnet till routerns port med Ny länk. Trafiken mäts på routerns port.'}</p>}
    {error && <div className="form-error" role="alert">{error}</div>}<button className="primary" disabled={busy}>{busy ? 'Sparar…' : device ? 'Spara ändringar' : server ? 'Skapa server' : 'Skapa moln'}</button>
  </form>
}

function Login({ onLogin }: { onLogin: () => void }) {
  const [username, setUsername] = useState('admin'), [password, setPassword] = useState(''), [error, setError] = useState(''), [busy, setBusy] = useState(false)
  async function submit(event: FormEvent) {
    event.preventDefault(); setBusy(true); setError('')
    try { await api('/login', { method: 'POST', body: JSON.stringify({ username, password }) }); onLogin() }
    catch (e) { setError((e as Error).message) } finally { setBusy(false) }
  }
  return <main className="login-page"><section className="login-panel">
    <div className="brand"><span className="brand-icon"><TopologyMark size={18}/></span><strong>Trafficflow</strong></div>
    <p className="login-lead">Logga in för att se nätet.</p>
    <form onSubmit={submit}><label>Användarnamn<input autoComplete="username" value={username} onChange={e => setUsername(e.target.value)} required /></label><label>Lösenord<input type="password" autoComplete="current-password" value={password} onChange={e => setPassword(e.target.value)} required autoFocus /></label>
      {error && <div className="form-error" role="alert">{error}</div>}<button className="primary" disabled={busy}>{busy ? 'Loggar in…' : 'Logga in'}</button></form>
  </section></main>
}

const authOptions = <><option value="SHA1">SHA1</option><option value="MD5">MD5</option><option value="SHA256">SHA256</option></>

function AddDevice({ onDone, onCancel }: { onDone: () => void; onCancel: () => void }) {
  const [os, setOs] = useState<'routeros' | 'swos'>('routeros'), [address, setAddress] = useState(''), [community, setCommunity] = useState(''), [user, setUser] = useState(''), [authPassword, setAuthPassword] = useState(''), [privPassword, setPrivPassword] = useState(''), [authProtocol, setAuthProtocol] = useState('SHA1'), [version, setVersion] = useState<'3' | '2c'>('3'), [error, setError] = useState(''), [busy, setBusy] = useState(false)
  const v2c = os === 'swos' || version === '2c'
  async function submit(event: FormEvent) {
    event.preventDefault(); setBusy(true); setError('')
    try { await api('/devices', { method: 'POST', body: JSON.stringify({ address, os, snmpVersion: v2c ? '2c' : '3', community, user, authPassword, privPassword, authProtocol: v2c ? '' : authProtocol }) }); onDone() }
    catch (e) { setError((e as Error).message) } finally { setBusy(false) }
  }
  return <form className="inline-form" onSubmit={submit}><FormTitle title="Ny enhet" onCancel={onCancel}/>
    <label>Operativsystem<select value={os} onChange={e => setOs(e.target.value as 'routeros' | 'swos')}><option value="routeros">RouterOS 7</option><option value="swos">SwOS · SNMPv2c</option></select></label>
    {os === 'routeros' && <label>SNMP-version<select value={version} onChange={e => setVersion(e.target.value as '3' | '2c')}><option value="3">SNMPv3 · krypterad (rekommenderas)</option><option value="2c">SNMPv2c · okrypterad</option></select></label>}
    <label>IP-adress eller DNS-namn<input value={address} onChange={e => setAddress(e.target.value)} placeholder="192.168.1.1 eller switch1.example.lan" autoCapitalize="off" spellCheck={false} required /></label>
    {v2c ? <label>SNMP-community<input value={community} onChange={e => setCommunity(e.target.value)} type="password" required /></label> : <><label>SNMPv3-användare<input value={user} onChange={e => setUser(e.target.value)} required /></label><label>Autentiseringsprotokoll<select value={authProtocol} onChange={e => setAuthProtocol(e.target.value)}>{authOptions}</select></label><label>Autentiseringslösenord<input value={authPassword} onChange={e => setAuthPassword(e.target.value)} type="password" minLength={8} required /></label><label>Krypteringslösenord, AES<input value={privPassword} onChange={e => setPrivPassword(e.target.value)} type="password" minLength={8} required /></label></>}
    {error && <div className="form-error" role="alert">{error}</div>}<button className="primary" disabled={busy}>{busy ? 'Sparar…' : 'Lägg till enhet'}</button>
  </form>
}

function AddLink({ topology, onDone, onCancel }: { topology: Topology; onDone: () => void; onCancel: () => void }) {
  const [a, setA] = useState(''), [b, setB] = useState(''), [error, setError] = useState(''), [busy, setBusy] = useState(false)
  const interfaces = topology.interfaces.filter(i => topology.devices.some(d => d.id === i.deviceId))
  const label = (i: Interface) => `${topology.devices.find(d => d.id === i.deviceId)?.name || '?'} / ${i.name}`
  async function submit(event: FormEvent) { event.preventDefault(); setBusy(true); setError(''); try { await api('/links', { method: 'POST', body: JSON.stringify({ aInterfaceId: Number(a), bInterfaceId: Number(b) }) }); onDone() } catch (e) { setError((e as Error).message) } finally { setBusy(false) } }
  return <form className="inline-form" onSubmit={submit}><FormTitle title="Ny länk" onCancel={onCancel}/>
    <label>Port A<select value={a} onChange={e => setA(e.target.value)} required><option value="">Välj port</option>{interfaces.map(i => <option key={i.id} value={i.id}>{label(i)}</option>)}</select></label>
    <label>Port B<select value={b} onChange={e => setB(e.target.value)} required><option value="">Välj port</option>{interfaces.filter(i => topology.interfaces.find(x => x.id === Number(a))?.deviceId !== i.deviceId).map(i => <option key={i.id} value={i.id}>{label(i)}</option>)}</select></label>
    {error && <div className="form-error" role="alert">{error}</div>}<button className="primary" disabled={busy || !a || !b}>Skapa länk</button>
  </form>
}

const errorRate = (i: Interface) => (i.rxErrors || 0) + (i.txErrors || 0)
const formatErrors = (perMinute: number | null) => perMinute == null ? '–' : perMinute > 0 && perMinute < 1 ? '<1' : String(Math.round(perMinute))
function since(seconds: number) { const m = Math.max(0, Math.round(seconds / 60)); return m < 60 ? `${m} min` : m < 2880 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${Math.floor(m / 1440)} dygn` }

type Channel = 'discord' | 'email'

// Monday first, as a Swedish calendar; values are JavaScript/Go weekdays (0 = Sunday).
const WEEKDAYS: [number, string][] = [[1, 'Mån'], [2, 'Tis'], [3, 'Ons'], [4, 'Tor'], [5, 'Fre'], [6, 'Lör'], [0, 'Sön']]
const clock = (min: number) => `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`
const minutes = (value: string) => { const [h, m] = value.split(':').map(Number); return h * 60 + m }
const localInput = (ts: number) => { const d = new Date(ts * 1000); d.setMinutes(d.getMinutes() - d.getTimezoneOffset()); return d.toISOString().slice(0, 16) }
const shortTime = (ts: number) => new Date(ts * 1000).toLocaleString('sv-SE', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
function describeWindow(m: MaintenanceWindow) {
  if (m.startsAt !== null && m.endsAt !== null) return `${shortTime(m.startsAt)} – ${shortTime(m.endsAt)}`
  const days = m.days.length === 7 ? 'Varje dag' : WEEKDAYS.filter(([d]) => m.days.includes(d)).map(([, name]) => name).join(', ')
  return `${days} ${clock(m.startMin)}–${clock(m.endMin)}${m.endMin <= m.startMin ? ' (nästa dygn)' : ''}`
}

// Lives inside the alert form, so it uses plain buttons instead of a nested form.
// Lists every window, or only one device's when device is set. Refetches when the topology
// reports maintenance starting or ending.
function MaintenanceSection({ until, devices, device }: { until: number; devices: Device[]; device?: Device }) {
  const [target, setTarget] = useState(''), [state, setState] = useState<Maintenance | null>(null), [editing, setEditing] = useState(false), [error, setError] = useState(''), [busy, setBusy] = useState(false)
  const [mode, setMode] = useState<'once' | 'weekly'>('once'), [name, setName] = useState(''), [start, setStart] = useState(''), [end, setEnd] = useState(''), [days, setDays] = useState<number[]>([]), [from, setFrom] = useState('22:00'), [to, setTo] = useState('02:00')
  useEffect(() => { api<Maintenance>('/maintenance').then(setState).catch(e => setError((e as Error).message)) }, [until])
  function open() { const now = Math.floor(Date.now() / 60000) * 60; setStart(localInput(now)); setEnd(localInput(now + 3600)); setName(''); setDays([]); setTarget(''); setError(''); setEditing(true) }
  async function add() {
    const deviceId = device ? device.id : target ? Number(target) : null
    const body = mode === 'once'
      ? { name, deviceId, startsAt: start ? Math.floor(new Date(start).getTime() / 1000) : null, endsAt: end ? Math.floor(new Date(end).getTime() / 1000) : null }
      : { name, deviceId, days, startMin: minutes(from), endMin: minutes(to) }
    setBusy(true); setError('')
    try { setState(await api<Maintenance>('/maintenance', { method: 'POST', body: JSON.stringify(body) })); setEditing(false) } catch (e) { setError((e as Error).message) } finally { setBusy(false) }
  }
  async function remove(id: number) { setError(''); try { setState(await api<Maintenance>(`/maintenance/${id}`, { method: 'DELETE' })) } catch (e) { setError((e as Error).message) } }
  const toggleDay = (d: number) => setDays(list => list.includes(d) ? list.filter(x => x !== d) : [...list, d])
  const activeUntil = device ? until : state?.until || 0
  const windows = (state?.windows || []).filter(m => !device || m.deviceId === device.id)
  const deviceName = (id: number | null) => id === null ? 'Alla enheter' : devices.find(d => d.id === id)?.name || 'Okänd enhet'
  return <fieldset className="channel maintenance"><div className="maintenance-head"><strong>Underhåll</strong>{activeUntil > 0 && <span className="maintenance-active"><BellOff size={12}/> Tyst till {new Date(activeUntil * 1000).toLocaleTimeString('sv-SE', { hour: '2-digit', minute: '2-digit' })}</span>}</div>
    <small className="field-hint">{device?.os === 'external' ? `Larm för porten mot ${device.name} skickas inte under underhåll.` : device ? `Larm för ${device.name} och länkportarna mot den skickas inte under underhåll.` : 'Nya larm skickas inte under underhåll.'} Det som fortfarande är fel när fönstret slutar skickas då.</small>
    {windows.length > 0 && <div className="maintenance-list">{windows.map(m => <div key={m.id}><span><strong>{m.name || (m.startsAt !== null ? 'En gång' : 'Schema')}{!device && <em> · {deviceName(m.deviceId)}</em>}</strong><small>{describeWindow(m)}</small></span><button type="button" className="icon-button" aria-label={`Ta bort ${m.name || describeWindow(m)}`} title="Ta bort" onClick={() => remove(m.id)}><Trash2 size={14}/></button></div>)}</div>}
    {editing ? <div className="maintenance-editor" onKeyDown={e => { if (e.key === 'Enter' && e.target instanceof HTMLInputElement) { e.preventDefault(); add() } }}>
      <div className="segmented" role="radiogroup" aria-label="Typ av underhåll">{(['once', 'weekly'] as const).map(m => <button type="button" key={m} role="radio" aria-checked={mode === m} className={mode === m ? 'on' : ''} onClick={() => setMode(m)}>{m === 'once' ? 'En gång' : 'Schema'}</button>)}</div>
      {!device && <label>Gäller<select value={target} onChange={e => setTarget(e.target.value)}><option value="">Alla enheter</option>{devices.map(d => <option key={d.id} value={d.id}>{d.name}</option>)}</select></label>}
      <label>Namn (valfritt)<input value={name} onChange={e => setName(e.target.value)} maxLength={80} placeholder="Firmware-uppgradering"/></label>
      {mode === 'once' ? <>
        <label>Start<input type="datetime-local" value={start} onChange={e => setStart(e.target.value)}/></label>
        <label>Slut<input type="datetime-local" value={end} onChange={e => setEnd(e.target.value)}/></label>
      </> : <>
        <div className="weekdays" role="group" aria-label="Veckodagar">{WEEKDAYS.map(([d, label]) => <button type="button" key={d} aria-pressed={days.includes(d)} className={days.includes(d) ? 'on' : ''} onClick={() => toggleDay(d)}>{label}</button>)}</div>
        <div className="field-pair even"><label>Från<input type="time" value={from} onChange={e => setFrom(e.target.value)}/></label><label>Till<input type="time" value={to} onChange={e => setTo(e.target.value)}/></label></div>
        {from && to && minutes(to) <= minutes(from) && <small className="field-hint">Slutar {to} dygnet efter.</small>}
      </>}
      <div className="button-row"><button type="button" className="secondary" disabled={busy} onClick={add}>{busy ? 'Sparar…' : 'Lägg till'}</button><button type="button" className="secondary quiet" onClick={() => { setEditing(false); setError('') }}>Avbryt</button></div>
    </div> : <button type="button" className="secondary add-maintenance" onClick={open}><Plus size={14}/> Lägg till underhåll</button>}
    {error && <div className="form-error" role="alert">{error}</div>}
  </fieldset>
}

function AlertPanel({ topology, onSelect, onCancel }: { topology: Topology; onSelect: (deviceId: number) => void; onCancel: () => void }) {
  const [settings, setSettings] = useState<AlertSettings | null>(null), [recent, setRecent] = useState<Alarm[]>([]), [webhook, setWebhook] = useState(''), [password, setPassword] = useState(''), [to, setTo] = useState(''), [error, setError] = useState(''), [notice, setNotice] = useState(''), [busy, setBusy] = useState(false), [showHistory, setShowHistory] = useState(false)
  const [testing, setTesting] = useState<Channel | null>(null), [results, setResults] = useState<Partial<Record<Channel, { ok: boolean; text: string }>>>({})
  useEffect(() => { api<AlertSettings>('/alert-settings').then(s => { setSettings(s); setTo(s.to.join(', ')) }).catch(e => setError((e as Error).message)); api<{ recent: Alarm[] }>('/alarms').then(r => setRecent(r.recent)).catch(() => {}) }, [])
  const set = (patch: Partial<AlertSettings>) => setSettings(s => s && { ...s, ...patch })
  async function save() {
    if (!settings) return false
    const body = { discordEnabled: settings.discordEnabled, discordWebhook: webhook.trim(), emailEnabled: settings.emailEnabled, smtpHost: settings.smtpHost, smtpPort: Number(settings.smtpPort), smtpSecurity: settings.smtpSecurity, smtpUser: settings.smtpUser, smtpPassword: password, from: settings.from, to: to.split(/[,;\s]+/).filter(Boolean), errorsPerMinute: Number(settings.errorsPerMinute), pausePerMinute: Number(settings.pausePerMinute), newPorts: settings.newPorts }
    const saved = await api<AlertSettings>('/alert-settings', { method: 'PUT', body: JSON.stringify(body) })
    setSettings(saved); setTo(saved.to.join(', ')); setWebhook(''); setPassword('')
    return true
  }
  async function submit(event: FormEvent) { event.preventDefault(); setBusy(true); setError(''); setNotice(''); try { if (await save()) setNotice('Inställningarna är sparade.') } catch (e) { setError((e as Error).message) } finally { setBusy(false) } }
  // Saves first so the test uses what is in the form, then sends through that channel only.
  async function test(channel: Channel) {
    setTesting(channel); setError(''); setNotice(''); setResults(r => ({ ...r, [channel]: undefined }))
    try { await save(); await api('/alert-settings/test', { method: 'POST', body: JSON.stringify({ channel }) }); setResults(r => ({ ...r, [channel]: { ok: true, text: channel === 'discord' ? 'Skickat – kolla kanalen.' : 'Skickat – kolla inkorgen.' } })) }
    catch (e) { setResults(r => ({ ...r, [channel]: { ok: false, text: (e as Error).message } })) } finally { setTesting(null) }
  }
  const testButton = (channel: Channel) => <div className="channel-test"><button type="button" className="secondary" disabled={busy || testing !== null} onClick={() => test(channel)}><Send size={14}/> {testing === channel ? 'Skickar…' : channel === 'discord' ? 'Testa Discord' : 'Testa e-post'}</button>{results[channel] && <span className={results[channel]!.ok ? 'test-ok' : 'test-fail'} role="status">{results[channel]!.text}</span>}</div>
  const alarms = topology.alarms
  return <form className="inline-form alert-panel" onSubmit={submit}><FormTitle title="Larm" onCancel={onCancel}/>
    {alarms.length ? <div className="alarm-list">{alarms.map(a => <button type="button" key={a.id} className="alarm-item" onClick={() => a.deviceId && onSelect(a.deviceId)}><span className="status-dot offline"/><span><strong>{a.title}</strong><small>{a.kind === 'device' ? 'Svarar inte' : a.kind === 'errors' ? 'Många RX/TX-fel' : a.kind === 'pause' ? 'Många RX pause' : 'Porten är nere'} · {since(topology.serverTime - a.startedAt)}{a.quiet && ' · tyst under underhåll'}</small></span></button>)}</div> : <p className="muted">Inga aktiva larm. Enheter som slutar svara och länkportar som går ner eller får många RX/TX-fel eller RX pause larmar efter ungefär 30 sekunder.</p>}
    <MaintenanceSection until={topology.maintenanceUntil} devices={topology.devices}/>
    {settings ? <>
      <label>Larma vid RX/TX-fel per minut<input value={settings.errorsPerMinute} onChange={e => set({ errorsPerMinute: Number(e.target.value) })} type="number" min={0} max={1000000} required/><small className="field-hint">Gäller länkportar och portar med larm på. 0 stänger av fellarmet.</small></label>
      <label>Larma vid RX pause per minut<input value={settings.pausePerMinute} onChange={e => set({ pausePerMinute: Number(e.target.value) })} type="number" min={0} max={100000000} required/><small className="field-hint">Pause-ramar som grannen skickar när den inte hinner ta emot. 0 stänger av pauselarmet.</small></label>
      <label className="check"><input type="checkbox" checked={settings.newPorts} onChange={e => set({ newPorts: e.target.checked })}/> Meddela när en port kopplas in för första gången</label>
      <fieldset className="channel"><label className="check"><input type="checkbox" checked={settings.discordEnabled} onChange={e => set({ discordEnabled: e.target.checked })}/> Discord</label>
        {settings.discordEnabled && <label>Webhook-URL<input value={webhook} onChange={e => setWebhook(e.target.value)} type="password" autoComplete="off" placeholder={settings.hasDiscordWebhook ? 'Sparad – lämna tomt' : 'https://discord.com/api/webhooks/…'} required={!settings.hasDiscordWebhook}/></label>}{settings.discordEnabled && testButton('discord')}</fieldset>
      <fieldset className="channel"><label className="check"><input type="checkbox" checked={settings.emailEnabled} onChange={e => set({ emailEnabled: e.target.checked })}/> E-post</label>
        {settings.emailEnabled && <>
          <label>SMTP-server<input value={settings.smtpHost} onChange={e => set({ smtpHost: e.target.value })} placeholder="smtp.example.com" autoCapitalize="off" spellCheck={false} required/></label>
          <div className="field-pair"><label>Port<input value={settings.smtpPort} onChange={e => set({ smtpPort: Number(e.target.value) })} type="number" min={1} max={65535} required/></label><label>Kryptering<select value={settings.smtpSecurity} onChange={e => { const v = e.target.value as AlertSettings['smtpSecurity']; set({ smtpSecurity: v, smtpPort: v === 'tls' ? 465 : v === 'starttls' ? 587 : 25 }) }}><option value="starttls">STARTTLS</option><option value="tls">TLS</option><option value="none">Ingen</option></select></label></div>
          <label>Användare (valfritt)<input value={settings.smtpUser} onChange={e => set({ smtpUser: e.target.value })} autoComplete="off"/></label>
          {settings.smtpUser && <label>Lösenord<input value={password} onChange={e => setPassword(e.target.value)} type="password" autoComplete="new-password" placeholder={settings.hasSmtpPassword ? 'Sparat – lämna tomt' : ''}/></label>}
          <label>Avsändare<input value={settings.from} onChange={e => set({ from: e.target.value })} type="email" placeholder="trafficflow@example.com" required/></label>
          <label>Mottagare<input value={to} onChange={e => setTo(e.target.value)} placeholder="noc@example.com, jour@example.com" required/></label>
          {testButton('email')}
        </>}</fieldset>
      {settings.lastError && <div className="form-error" role="alert">Senaste utskick misslyckades {new Date(settings.lastErrorAt * 1000).toLocaleTimeString('sv-SE')}: {settings.lastError}</div>}
      {error && <div className="form-error" role="alert">{error}</div>}{notice && <p className="form-notice" role="status">{notice}</p>}
      <button className="primary" disabled={busy || testing !== null}>{busy ? 'Sparar…' : 'Spara'}</button>
    </> : !error ? <p className="muted">Hämtar inställningar…</p> : <div className="form-error" role="alert">{error}</div>}
    {recent.length > 0 && <div><button type="button" className="dismissed-toggle history-toggle" aria-expanded={showHistory} onClick={() => setShowHistory(!showHistory)}><ChevronRight size={14} className={showHistory ? 'open' : ''}/> Historik <span>{recent.length}</span></button>
      {showHistory && <div className="alarm-history">{recent.map(a => <div key={a.id}><strong>{a.title}</strong><small>{new Date(a.startedAt * 1000).toLocaleString('sv-SE', { dateStyle: 'short', timeStyle: 'short' })} · {a.kind === 'newport' ? 'uppe för första gången' : `${a.kind === 'errors' ? 'fel i' : a.kind === 'pause' ? 'pause i' : 'nere'} ${since((a.clearedAt || a.startedAt) - a.startedAt)}`}</small></div>)}</div>}</div>}
  </form>
}

function EditDevice({ device, onDone, onCancel }: { device: Device; onDone: () => void; onCancel: () => void }) {
  const [address, setAddress] = useState(device.address), [community, setCommunity] = useState(''), [user, setUser] = useState(''), [authPassword, setAuthPassword] = useState(''), [privPassword, setPrivPassword] = useState(''), [authProtocol, setAuthProtocol] = useState(''), [webUser, setWebUser] = useState(device.webUser), [webPassword, setWebPassword] = useState(''), [error, setError] = useState(''), [busy, setBusy] = useState(false)
  async function submit(event: FormEvent) {
    event.preventDefault(); setBusy(true); setError('')
    try { await api(`/devices/${device.id}`, { method: 'PATCH', body: JSON.stringify({ address, community, user, authPassword, privPassword, authProtocol, webUser, webPassword }) }); onDone() }
    catch (e) { setError((e as Error).message) } finally { setBusy(false) }
  }
  return <form className="inline-form" onSubmit={submit}><FormTitle title="Redigera enhet" onCancel={onCancel}/>
    <label>IP-adress eller DNS-namn<input value={address} onChange={e => setAddress(e.target.value)} autoCapitalize="off" spellCheck={false} required /></label>
    {device.snmpVersion === '2c' ? <label>SNMP-community<input value={community} onChange={e => setCommunity(e.target.value)} type="password" placeholder="Oförändrad" autoComplete="off" /></label> : <><label>SNMPv3-användare<input value={user} onChange={e => setUser(e.target.value)} placeholder="Oförändrad" autoComplete="off" /></label><label>Autentiseringsprotokoll<select value={authProtocol} onChange={e => setAuthProtocol(e.target.value)}><option value="">Oförändrat</option>{authOptions}</select></label><label>Autentiseringslösenord<input value={authPassword} onChange={e => setAuthPassword(e.target.value)} type="password" minLength={8} placeholder="Oförändrat" autoComplete="new-password" /></label><label>Krypteringslösenord, AES<input value={privPassword} onChange={e => setPrivPassword(e.target.value)} type="password" minLength={8} placeholder="Oförändrat" autoComplete="new-password" /></label></>}
    {device.os === 'swos' && <><label>Webbanvändare, SwOS<input value={webUser} onChange={e => setWebUser(e.target.value)} placeholder="Ingen" autoCapitalize="off" spellCheck={false} autoComplete="off" /><small className="field-hint">Används bara för att läsa RX pause, som SwOS inte har i SNMP. Töm fältet för att ta bort inloggningen.</small></label>
      {webUser.trim() && <label>Webblösenord<input value={webPassword} onChange={e => setWebPassword(e.target.value)} type="password" placeholder={device.webUser ? 'Oförändrat' : ''} required={!device.webUser} autoComplete="new-password" /></label>}</>}
    <p className="muted">Lämna SNMP-fälten tomma för att behålla sparade uppgifter. Portar, länkar och historik behålls.</p>
    {error && <div className="form-error" role="alert">{error}</div>}<button className="primary" disabled={busy}>{busy ? 'Sparar…' : 'Spara ändringar'}</button>
  </form>
}

// Phones get their own layout: one view at a time, a bottom tab bar and the detail panel as a
// bottom sheet. Landscape phones count too, since the desktop columns need more height than they have.
const phoneQuery = '(max-width: 720px), (pointer: coarse) and (max-height: 500px)'
function useMedia(query: string) {
  const [matches, setMatches] = useState(() => window.matchMedia(query).matches)
  useEffect(() => { const mq = window.matchMedia(query), update = () => setMatches(mq.matches); mq.addEventListener('change', update); update(); return () => mq.removeEventListener('change', update) }, [query])
  return matches
}

type Sheet = { expanded: boolean; onExpand: (expanded: boolean) => void }

// Tap the handle to switch between half and full height; swipe it up to expand, down to shrink or close.
function SheetHandle({ sheet, onClose }: { sheet: Sheet; onClose: () => void }) {
  const start = useRef<number | null>(null), swiped = useRef(false)
  return <button type="button" className="sheet-handle" aria-label={sheet.expanded ? 'Minska panelen' : 'Förstora panelen'}
    onPointerDown={e => { start.current = e.clientY; swiped.current = false }}
    onPointerUp={e => { if (start.current == null) return; const dy = e.clientY - start.current; start.current = null
      if (dy > 50) { swiped.current = true; sheet.expanded ? sheet.onExpand(false) : onClose() } else if (dy < -40) { swiped.current = true; sheet.onExpand(true) } }}
    onClick={() => { if (!swiped.current) sheet.onExpand(!sheet.expanded); swiped.current = false }}><i/></button>
}

function PanelHead({ kind, icon, title, subtitle, onClose }: { kind: string; icon: ReactNode; title: ReactNode; subtitle?: ReactNode; onClose: () => void }) {
  return <header className="panel-head"><span className="panel-icon">{icon}</span><div><span className="panel-kind">{kind}</span><h2>{title}</h2>{subtitle && <p className="panel-subtitle">{subtitle}</p>}</div><button className="icon-button" aria-label="Stäng detaljer" onClick={onClose}><X size={17}/></button></header>
}

function DetailPanel({ topology, selection, sheet, onClose, onDelete, onSaved, onError }: { topology: Topology; selection: Selection; sheet?: Sheet; onClose: () => void; onDelete: () => void; onSaved: () => void; onError: (message: string) => void }) {
  const [editing, setEditing] = useState(false), [range, setRange] = useState('1h'), [points, setPoints] = useState<Point[]>([]), [loading, setLoading] = useState(false)
  const link = selection?.kind === 'link' ? topology.links.find(l => l.id === selection.id) : undefined
  const device = selection?.kind === 'device' ? topology.devices.find(d => d.id === selection.id) : undefined
  const a = link && topology.interfaces.find(i => i.id === link.aInterfaceId), b = link && topology.interfaces.find(i => i.id === link.bInterfaceId)
  const da = a && topology.devices.find(d => d.id === a.deviceId), db = b && topology.devices.find(d => d.id === b.deviceId)
  useEffect(() => { if (!link) return; let live = true; setLoading(true); api<{ points: Point[] }>(`/history?link=${link.id}&range=${range}`).then(data => { if (live) setPoints(data.points) }).catch(e => { if (live) onError((e as Error).message) }).finally(() => { if (live) setLoading(false) }); return () => { live = false } }, [link?.id, range, topology.serverTime])
  useEffect(() => { setEditing(false) }, [selection?.kind, selection?.id])
  const panel = (children: ReactNode) => <aside className={`details ${sheet ? 'is-sheet' : ''} ${sheet?.expanded ? 'is-expanded' : ''}`}>{sheet && <SheetHandle sheet={sheet} onClose={onClose}/>}{children}</aside>
  if (!selection || (!link && !device)) return <aside className="details empty-details"><MousePointerClick size={22}/><h2>Välj en enhet eller länk</h2><p>Klicka på kartan för att se portar, status och trafikhistorik.</p></aside>
  async function remove(kind: 'devices' | 'links', id: number) { if (!window.confirm(kind === 'devices' ? 'Ta bort enheten och dess länkar?' : 'Ta bort länken?')) return; try { await api(`/${kind}/${id}`, { method: 'DELETE' }); onDelete() } catch (e) { onError((e as Error).message) } }
  const fresh = (i: Interface) => i.lastSample != null && topology.serverTime - i.lastSample <= 45
  async function setIgnore(d: Device, flag: 'ignorePause' | 'ignoreErrors') { try { await api(`/devices/${d.id}/alerts`, { method: 'PUT', body: JSON.stringify({ [flag]: !d[flag] }) }); onSaved() } catch (e) { onError((e as Error).message) } }
  if (device?.os === 'external') {
    const port = topology.interfaces.find(i => i.deviceId === device.id), traffic = externalTraffic(topology, device)
    const server = isServer(device), noun = server ? 'server' : 'moln', kind = server ? 'server' : 'cloud'
    const peers = topology.links.flatMap(l => { const peerId = l.aInterfaceId === port?.id ? l.bInterfaceId : l.bInterfaceId === port?.id ? l.aInterfaceId : null; const peer = topology.interfaces.find(i => i.id === peerId); return peer ? [{ link: l, peer, owner: topology.devices.find(d => d.id === peer.deviceId) }] : [] })
    return panel(<>
      <PanelHead kind={deviceKind(device)} icon={<DeviceIcon device={device} size={20}/>} title={device.name} subtitle={externalLabel(device)} onClose={onClose}/>
      {editing && <ExternalForm key={device.id} kind={kind} device={device} capacity={port?.speedBps} onCancel={() => setEditing(false)} onDone={() => { setEditing(false); onSaved() }}/>}
      {server
        ? <div className="traffic-pair"><div><span><ArrowDownRight size={14}/> Till servern</span><strong>{formatRate(traffic.outbound)}</strong></div><div><span><ArrowUpRight size={14}/> Från servern</span><strong>{formatRate(traffic.inbound)}</strong></div></div>
        : <div className="traffic-pair"><div><span><ArrowDownRight size={14}/> In till nätet</span><strong>{formatRate(traffic.inbound)}</strong></div><div><span><ArrowUpRight size={14}/> Ut från nätet</span><strong>{formatRate(traffic.outbound)}</strong></div></div>}
      <dl className="facts"><div><dt>{server ? 'Nätkortets hastighet' : 'Avtalad kapacitet'}</dt><dd>{port?.speedBps ? formatRate(port.speedBps) : server ? 'Switchportens hastighet' : 'Portens hastighet'}</dd></div></dl>
      <div className="section-heading"><h3>Anslutningar</h3><span>{peers.length}</span></div>
      {peers.length ? <div className="port-list">{peers.map(({ link, peer, owner }) => <div className="port-row" key={link.id}><span className={`status-dot ${peer.status}`}/><div><strong>{owner?.name || 'Okänd'} / {peer.name}</strong><small>{formatRate(peer.speedBps)}</small></div>{server
        ? <div className="port-rate"><span>↓ {fresh(peer) ? formatRate(peer.txBps) : '–'}</span><span>↑ {fresh(peer) ? formatRate(peer.rxBps) : '–'}</span></div>
        : <div className="port-rate">{fresh(peer) ? formatRate(peer.rxBps) : '–'}<small>in</small></div>}</div>)}</div> : <p className="muted">Inte kopplat ännu. Använd Ny länk och välj {device.name} / Anslutning mot {server ? 'switchporten' : 'routerns port'}.</p>}
      <label className="check ignore-pause"><input type="checkbox" checked={device.ignorePause} onChange={() => setIgnore(device, 'ignorePause')}/> Ignorera RX pause-larm<small className="field-hint">Gäller {server ? 'switchporten mot servern' : 'routerns port mot molnet'}. Porten larmar fortfarande när den går ner.</small></label>
      <label className="check ignore-pause"><input type="checkbox" checked={device.ignoreErrors} onChange={() => setIgnore(device, 'ignoreErrors')}/> Ignorera fellarm (RX/TX-fel)<small className="field-hint">Till exempel tills en trasig kabel är bytt. Porten larmar fortfarande när den går ner.</small></label>
      <div className="inline-form maintenance-box"><MaintenanceSection key={device.id} until={device.maintenanceUntil} devices={topology.devices} device={device}/></div>
      <div className="detail-foot">{!editing && <button className="secondary" onClick={() => setEditing(true)}><Pencil size={15}/> Redigera {noun}</button>}<button className="text-danger" onClick={() => remove('devices', device.id)}><Trash2 size={15}/> Ta bort {noun}</button></div>
    </>)
  }
  if (device) {
    const ports = topology.interfaces.filter(i => i.deviceId === device.id)
    const up = ports.filter(i => i.status === 'up').length
    const linked = new Set(topology.links.flatMap(l => [l.aInterfaceId, l.bInterfaceId])), alarmed = new Set(topology.alarms.map(a => a.interfaceId))
    async function toggleAlert(i: Interface) { try { await api(`/interfaces/${i.id}`, { method: 'PATCH', body: JSON.stringify({ alert: !i.alert }) }); onSaved() } catch (e) { onError((e as Error).message) } }
    const alertButton = (i: Interface) => { const always = linked.has(i.id), on = always || i.alert; return <button className={`port-alert ${on ? 'on' : ''}`} disabled={always} aria-pressed={on} aria-label={`Larm för ${i.name}`} title={always ? 'Länkport – bevakas alltid' : on ? 'Larmar när porten går ner. Klicka för att stänga av.' : 'Larma när porten går ner'} onClick={() => toggleAlert(i)}>{on ? <BellRing size={14}/> : <BellOff size={14}/>}</button> }
    return panel(<>
      <PanelHead kind={deviceKind(device)} icon={<DeviceIcon device={device} size={20}/>} title={device.name} subtitle={<span className="mono">{addressLabel(device)}</span>} onClose={onClose}/>
      <div className={`status-line ${device.status}`}><span className={`status-dot ${device.status}`}/>{device.status === 'online' ? 'Svarar' : device.status === 'offline' ? 'Svarar inte' : 'Väntar på första mätningen'}<span className="status-line-time"><Clock3 size={13}/> {formatTime(device.lastSeen)}</span></div>
      {device.location && <div className="detail-location"><MapPin size={14}/> {device.location}</div>}
      {device.maintenanceUntil > 0 && <div className="detail-location maintenance-active"><BellOff size={14}/> Underhåll till {new Date(device.maintenanceUntil * 1000).toLocaleTimeString('sv-SE', { hour: '2-digit', minute: '2-digit' })} – larm skickas inte</div>}
      {device.lastError && <div className="notice-error">{device.lastError}</div>}
      {editing && <EditDevice key={device.id} device={device} onCancel={() => setEditing(false)} onDone={() => { setEditing(false); onSaved() }}/>}
      <div className="section-heading"><h3>Portar</h3><span>{up} uppe av {ports.length}</span></div>
      {ports.length ? <div className="port-list">{ports.map(i => <div className={`port-row ${i.status} ${alarmed.has(i.id) ? 'is-alarm' : ''}`} key={i.id}><span className={`status-dot ${i.status}`}/><div><strong>{i.name}</strong><small>{i.description && i.description !== i.name ? i.description : i.status === 'up' && i.speedBps ? formatRate(i.speedBps) : i.status === 'down' ? 'Ingen länk' : 'Okänd status'}</small>{fresh(i) && errorRate(i) > 0 && <small className="port-errors" title="RX/TX-fel per minut senaste mätningen">RX/TX-fel {formatErrors(i.rxErrors)} / {formatErrors(i.txErrors)} per min</small>}{fresh(i) && (i.rxPause || 0) > 0 && <small className="port-errors" title="Mottagna pause-ramar per minut senaste mätningen">RX pause {formatErrors(i.rxPause)} per min</small>}</div>{fresh(i) && i.status === 'up' && <div className="port-rate"><span>↓ {formatRate(i.rxBps)}</span><span>↑ {formatRate(i.txBps)}</span></div>}{alertButton(i)}</div>)}</div> : <p className="muted">Portar visas efter första lyckade SNMP-avläsningen.</p>}
      <label className="check ignore-pause"><input type="checkbox" checked={device.ignorePause} onChange={() => setIgnore(device, 'ignorePause')}/> Ignorera RX pause-larm<small className="field-hint">Portarna larmar fortfarande när de går ner.</small></label>
      <label className="check ignore-pause"><input type="checkbox" checked={device.ignoreErrors} onChange={() => setIgnore(device, 'ignoreErrors')}/> Ignorera fellarm (RX/TX-fel)<small className="field-hint">Till exempel tills en trasig kabel är bytt. Portarna larmar fortfarande när de går ner.</small></label>
      <div className="inline-form maintenance-box"><MaintenanceSection key={device.id} until={device.maintenanceUntil} devices={topology.devices} device={device}/></div>
      <div className="detail-foot">{!editing && <button className="secondary" onClick={() => setEditing(true)}><Pencil size={15}/> Redigera enhet</button>}<button className="text-danger" onClick={() => remove('devices', device.id)}><Trash2 size={15}/> Ta bort enhet</button></div>
    </>)
  }
  const current = a && fresh(a) && a.rxBps != null && a.txBps != null ? { rx: a.rxBps, tx: a.txBps, time: a.lastSample } : b && fresh(b) && b.rxBps != null && b.txBps != null ? { rx: b.txBps, tx: b.rxBps, time: b.lastSample } : null
  const linkUp = a?.status === 'up' && b?.status === 'up'
  const linkSpeed = Math.min(a?.speedBps || Infinity, b?.speedBps || Infinity), linkLoad = current && linkUp && linkSpeed !== Infinity ? Math.max(current.rx, current.tx) / linkSpeed * 100 : null
  return panel(<>
    <PanelHead kind={`Länk #${link?.id}`} icon={<Cable size={20} strokeWidth={1.7}/>} title={<>{da?.name || 'Okänd'} <span className="arrow-inline">↔</span> {db?.name || 'Okänd'}</>} subtitle={link?.source === 'manual' ? 'Manuellt skapad' : link?.source === 'confirmed' ? 'Bekräftat förslag' : link?.source === 'mac' ? 'Upptäckt via MAC-tabeller' : 'Bekräftad via LLDP'} onClose={onClose}/>
    <div className={`status-line ${linkUp ? 'online' : 'offline'}`}><span className={`status-dot ${linkUp ? 'online' : 'offline'}`}/>{linkUp ? 'Uppe' : 'Nere eller okänd'}<span className="status-line-time"><Clock3 size={13}/> {formatTime(current?.time)}</span></div>
    <div className="endpoint-grid"><div><small>A</small><strong>{a?.name || '–'}</strong><span>{da?.name}</span></div><div><small>B</small><strong>{b?.name || '–'}</strong><span>{db?.name}</span></div></div>
    <div className="traffic-pair"><div><span><ArrowDownRight size={14}/> In mot A</span><strong>{current ? formatRate(current.rx) : '–'}</strong></div><div><span><ArrowUpRight size={14}/> Ut från A</span><strong>{current ? formatRate(current.tx) : '–'}</strong></div></div>
    <div className="load-row"><div className="load-label"><span>Beläggning</span><strong style={{ color: linkLoad != null && linkLoad > 40 ? loadColor(linkLoad) : undefined }}>{linkLoad == null ? '–' : `${Math.round(linkLoad)} %`}</strong><span>av {formatRate(linkSpeed === Infinity ? null : linkSpeed)}</span></div><span className="meter meter-large"><i style={{ width: `${linkLoad == null ? 0 : Math.min(100, Math.max(1, linkLoad))}%`, background: loadColor(linkLoad) }}/></span></div>
    <div className="section-heading"><h3>Trafikhistorik</h3><div className="range-tabs" role="tablist">{['1h','24h','7d','30d'].map(x => <button key={x} role="tab" aria-selected={range === x} className={range === x ? 'active' : ''} onClick={() => setRange(x)}>{x}</button>)}</div></div>
    <div className="chart-wrap">{loading && !points.length ? <div className="chart-empty">Hämtar mätningar…</div> : points.length ? <ResponsiveContainer width="100%" height="100%"><AreaChart data={points} margin={{ top: 8, right: 4, left: -18, bottom: 0 }}><defs><linearGradient id="rxFill" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stopColor={chartIn} stopOpacity={0.28}/><stop offset="100%" stopColor={chartIn} stopOpacity={0}/></linearGradient></defs><CartesianGrid vertical={false} stroke="oklch(30% .01 165)"/><XAxis dataKey="ts" tickFormatter={v => new Date(v * 1000).toLocaleTimeString('sv-SE',{ hour:'2-digit',minute:'2-digit' })} tick={{ fontSize: 10, fill: 'oklch(62% .012 165)' }} axisLine={false} tickLine={false} minTickGap={24}/><YAxis tickFormatter={v => formatRate(v).split(' ')[0]} tick={{ fontSize: 10, fill: 'oklch(62% .012 165)' }} axisLine={false} tickLine={false}/><Tooltip labelFormatter={v => formatTime(Number(v))} formatter={v => formatRate(Number(v))} contentStyle={{ background: 'oklch(23% .01 165)', border: '1px solid oklch(34% .012 165)', borderRadius: 6, fontSize: 12, color: 'oklch(92% .008 165)' }} labelStyle={{ color: 'oklch(72% .012 165)' }} cursor={{ stroke: 'oklch(45% .012 165)' }}/><Area type="monotone" dataKey="rxBps" name="In" stroke={chartIn} fill="url(#rxFill)" strokeWidth={1.8} dot={false} isAnimationActive={false}/><Area type="monotone" dataKey="txBps" name="Ut" stroke={chartOut} fill="none" strokeWidth={1.5} dot={false} isAnimationActive={false}/></AreaChart></ResponsiveContainer> : <div className="chart-empty">Historik visas när länken har mätts.</div>}</div>
    <div className="chart-legend"><span><i style={{ background: chartIn }}/> In mot A</span><span><i style={{ background: chartOut }}/> Ut från A</span></div>
    <div className="detail-foot"><button className="text-danger" onClick={() => link && remove('links', link.id)}><Trash2 size={15}/> Ta bort länk</button></div>
  </>)
}

export default function App() {
  const [authenticated, setAuthenticated] = useState<boolean | null>(null), [topology, setTopology] = useState<Topology | null>(null), [selection, setSelection] = useState<Selection>(null), [panel, setPanel] = useState<'device' | 'link' | 'cloud' | 'server' | 'alerts' | null>(null), [error, setError] = useState(''), [query, setQuery] = useState(''), [nodes, setNodes, onNodesChange] = useNodesState<NetworkNode>([])
  const [lastContact, setLastContact] = useState(0), [now, setNow] = useState(Date.now())
  const refresh = useCallback(async () => { try { const data = await api<Topology>('/topology'); setTopology(data); setLastContact(Date.now()); setError('') } catch (e) { if ((e as Error).message.includes('Inloggning') || (e as Error).message.includes('Sessionen')) setAuthenticated(false); else setError((e as Error).message) } }, [])
  useEffect(() => { api('/me').then(() => setAuthenticated(true)).catch(() => setAuthenticated(false)) }, [])
  useEffect(() => { if (!authenticated) return; refresh(); const timer = setInterval(refresh, 15000); return () => clearInterval(timer) }, [authenticated, refresh])
  useEffect(() => { const timer = setInterval(() => setNow(Date.now()), 5000); return () => clearInterval(timer) }, [])
  useEffect(() => { if (!topology) return; setNodes(existing => { let arranged: ReturnType<typeof arrangeMap> | undefined; return topology.devices.map(device => { const old = existing.find(n => n.id === String(device.id)); const saved = device.x != null && device.y != null ? { x: device.x, y: device.y } : undefined; const current = topology.interfaces.filter(i => i.deviceId === device.id && i.lastSample && topology.serverTime - i.lastSample <= 45 && i.rxBps != null); const position = old?.position || saved || (arranged ??= arrangeMap(topology.devices, topology.interfaces, topology.links)).get(device.id) || { x: 0, y: 0 }; return { id: String(device.id), type: 'networkDevice', position, data: { device, traffic: current.length ? current.reduce((sum, i) => ({ rx: sum.rx + (i.rxBps || 0), tx: sum.tx + (i.txBps || 0) }), { rx: 0, tx: 0 }) : null, external: device.os === 'external' ? externalTraffic(topology, device) : undefined }, selected: selection?.kind === 'device' && selection.id === device.id } }) }) }, [topology, selection, setNodes])
  const flow = useRef<ReactFlowInstance<NetworkNode, TrafficEdge> | null>(null)
  async function savePositions(positions: { id: number; x: number; y: number }[]) { try { await api('/layout', { method: 'PUT', body: JSON.stringify({ positions }) }) } catch (e) { setError((e as Error).message) } }
  function arrange() { if (!topology) return; const positions = arrangeMap(topology.devices, topology.interfaces, topology.links); setNodes(existing => existing.map(n => ({ ...n, position: positions.get(Number(n.id)) || n.position }))); requestAnimationFrame(() => flow.current?.fitView({ padding: 0.15, duration: 300 })); savePositions([...positions].map(([id, p]) => ({ id, ...p }))) }
  const phone = useMedia(phoneQuery)
  const [view, setView] = useState<'map' | 'devices' | 'alerts'>('map'), [sheetExpanded, setSheetExpanded] = useState(false)
  // Hidden side panels on desktop, remembered per browser. A panel still opens when it has
  // something to show: a form or the alert panel on the left, a selection on the right.
  const [hidden, setHidden] = useState<{ left: boolean; right: boolean }>(() => { try { return { left: false, right: false, ...JSON.parse(localStorage.getItem('tf-panels') || '{}') } } catch { return { left: false, right: false } } })
  function toggleSide(side: 'left' | 'right') {
    const next = { ...hidden, [side]: !hidden[side] }
    setHidden(next)
    if (side === 'left' && next.left) setPanel(null)
    if (side === 'right' && next.right) setSelection(null)
    try { localStorage.setItem('tf-panels', JSON.stringify(next)) } catch { /* not remembered */ }
  }
  useEffect(() => { if (!selection) setSheetExpanded(false) }, [selection])
  // Pans the map so the given devices sit in the part of the map the bottom sheet leaves visible.
  function focus(ids: number[]) {
    requestAnimationFrame(() => {
      const instance = flow.current, map = document.querySelector('.map-area')
      const found = ids.flatMap(id => { const n = instance?.getNode(String(id)); return n ? [n] : [] })
      if (!instance || !map || !found.length) return
      const xs = found.map(n => n.position.x + (n.measured?.width ?? 176) / 2), ys = found.map(n => n.position.y + (n.measured?.height ?? 84) / 2)
      const zoom = Math.max(instance.getZoom(), 0.85), sheet = document.querySelector('.details.is-sheet')?.clientHeight ?? window.innerHeight * 0.55
      const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches
      instance.setCenter((Math.min(...xs) + Math.max(...xs)) / 2, (Math.min(...ys) + Math.max(...ys)) / 2 + Math.min(sheet, map.clientHeight * 0.7) / 2 / zoom, { zoom, duration: reduced ? 0 : 300 })
    })
  }
  // On a phone, choosing something from a list opens the map with that device or link in view.
  function show(next: NonNullable<Selection>) {
    setSelection(next)
    if (!phone || !topology) return
    setView('map')
    const link = next.kind === 'link' ? topology.links.find(l => l.id === next.id) : undefined
    focus(link ? topology.interfaces.filter(i => i.id === link.aInterfaceId || i.id === link.bInterfaceId).map(i => i.deviceId) : [next.id])
  }
  const edges = useMemo<TrafficEdge[]>(() => {
    if (!topology) return []
    const y = new Map(nodes.map(n => [n.id, n.position.y]))
    const fresh = (i: Interface) => i.lastSample != null && topology.serverTime - i.lastSample <= 45 && i.rxBps != null && i.txBps != null
    const result = topology.links.flatMap<TrafficEdge>(link => {
      const a = topology.interfaces.find(i => i.id === link.aInterfaceId), b = topology.interfaces.find(i => i.id === link.bInterfaceId)
      if (!a || !b) return []
      // Draw from the upper device to the lower one; "down" is traffic flowing toward the lower device.
      const [upper, lower] = (y.get(String(a.deviceId)) ?? 0) <= (y.get(String(b.deviceId)) ?? 0) ? [a, b] : [b, a]
      const down = fresh(lower) ? lower.rxBps : fresh(upper) ? upper.txBps : null
      const up = fresh(lower) ? lower.txBps : fresh(upper) ? upper.rxBps : null
      const linkUp = a.status === 'up' && b.status === 'up', selected = selection?.kind === 'link' && selection.id === link.id
      // Load is the busier direction as a share of the slower port's speed.
      const speeds = [a.speedBps, b.speedBps].filter(v => v > 0), speed = speeds.length ? Math.min(...speeds) : 0
      const load = linkUp && speed > 0 && down != null && up != null ? Math.max(down, up) / speed * 100 : null
      const stroke = selected ? selectColor : linkUp ? loadColor(load) : downColor
      return [{ id: String(link.id), source: String(upper.deviceId), target: String(lower.deviceId), type: 'traffic', data: { down, up, load, linkUp, labelAtSource: false }, selected, style: { stroke, strokeWidth: selected ? 3.5 : load != null && load > 40 ? 3 : 2, strokeDasharray: linkUp ? undefined : '5 5' } }]
    })
    const incoming = new Map<string, number>()
    for (const e of result) incoming.set(e.target, (incoming.get(e.target) || 0) + 1)
    for (const e of result) e.data!.labelAtSource = (incoming.get(e.target) || 0) > 1
    return result
  }, [topology, selection, nodes])
  const devices = topology?.devices.filter(d => d.os !== 'external') || []
  const online = devices.filter(d => d.status === 'online').length
  const linksUp = edges.filter(e => e.data?.linkUp).length
  const busiest = edges.reduce<TrafficEdge | undefined>((max, e) => e.data?.load != null && (max?.data?.load == null || e.data.load > max.data.load) ? e : max, undefined)
  const alarmCount = topology?.alarms.length || 0
  const stale = lastContact > 0 && now - lastContact > 45000
  const statusRank = (d: Device) => d.status === 'offline' ? 0 : d.os === 'external' ? 2 : 1
  const filteredDevices = (topology?.devices.filter(d => `${d.name} ${d.address} ${d.resolved} ${d.location}`.toLowerCase().includes(query.toLowerCase())) || []).sort((x, y) => statusRank(x) - statusRank(y) || x.name.localeCompare(y.name, 'sv', { numeric: true }))
  const activeCandidates = topology?.candidates.filter(c => !topology.links.some(l => l.aInterfaceId === c.localInterfaceId || l.bInterfaceId === c.localInterfaceId)) || []
  const [showDismissed, setShowDismissed] = useState(false)
  const dismissed = topology?.dismissedCandidates || []
  const portLabel = (id: number) => { const local = topology?.interfaces.find(i => i.id === id), source = topology?.devices.find(d => d.id === local?.deviceId); return `${source?.name || 'Okänd'} / ${local?.name || '?'}` }
  async function dismiss(candidate: Candidate) { try { await api(`/candidates/${candidate.id}/dismiss`, { method: 'POST' }); refresh() } catch (e) { setError((e as Error).message) } }
  async function restore(candidate: DismissedCandidate) { try { await api(`/dismissed-candidates/${candidate.id}`, { method: 'DELETE' }); refresh() } catch (e) { setError((e as Error).message) } }
  async function accept(candidate: Candidate) { try { await api(`/candidates/${candidate.id}/accept`, { method: 'POST' }); refresh() } catch (e) { setError((e as Error).message) } }
  async function logout() { try { await api('/logout', { method: 'POST' }) } finally { setAuthenticated(false); setTopology(null) } }
  if (authenticated === null) return <div className="app-loading"><TopologyMark size={24}/></div>
  if (!authenticated) return <Login onLogin={() => setAuthenticated(true)} />
  const health = <div className="health">
    <div className={online < devices.length ? 'is-bad' : ''}><span>Svarar</span><strong>{online}<small>/{devices.length}</small></strong></div>
    <div className={linksUp < edges.length ? 'is-bad' : ''}><span>Länkar uppe</span><strong>{linksUp}<small>/{edges.length}</small></strong></div>
    <button className="health-busiest" disabled={!busiest} onClick={() => busiest && show({ kind: 'link', id: Number(busiest.id) })} title="Visa den mest belastade länken"><span>Högst last</span><strong style={{ color: busiest?.data?.load != null && busiest.data.load > 40 ? loadColor(busiest.data.load) : undefined }}>{busiest?.data?.load != null ? `${Math.round(busiest.data.load)} %` : '–'}</strong></button>
  </div>
  const alertPanel = topology && <AlertPanel topology={topology} onSelect={id => show({ kind: 'device', id })} onCancel={() => phone ? setView('map') : setPanel(null)}/>
  const updated = topology ? new Date(topology.serverTime * 1000).toLocaleTimeString('sv-SE') : ''
  return <div className={`app-shell ${phone ? 'is-phone' : ''}`}><header className="topbar"><div className="brand"><span className="brand-icon"><TopologyMark size={18}/></span><strong>Trafficflow</strong></div><div className="topbar-actions">
      <span className={`live-indicator ${stale ? 'is-stale' : ''}`} title="Kartan hämtas var 15:e sekund">{stale ? <><AlertTriangle size={13}/> Ingen kontakt <span className="live-long">sedan </span>{new Date(lastContact).toLocaleTimeString('sv-SE')}</> : <><span className="pulse"/> {topology ? <><span className="live-long">Uppdaterad </span>{updated}</> : 'Ansluter…'}</>}</span>
      {!phone && <button className={`icon-button alarm-button ${alarmCount ? 'has-alarms' : ''}`} title={alarmCount ? `${alarmCount} aktiva larm` : topology?.maintenanceUntil ? 'Underhåll pågår – larm skickas inte' : 'Larm och aviseringar'} aria-label={alarmCount ? `${alarmCount} aktiva larm` : 'Larm och aviseringar'} aria-expanded={panel === 'alerts'} onClick={() => setPanel(panel === 'alerts' ? null : 'alerts')}>{alarmCount ? <BellRing size={16}/> : topology?.maintenanceUntil ? <BellOff size={16}/> : <Bell size={16}/>}{alarmCount > 0 && <span className="alarm-count">{alarmCount}</span>}</button>}<button className="icon-button" title="Uppdatera nu" aria-label="Uppdatera nu" onClick={refresh}><RefreshCw size={16}/></button><button className="icon-button" title="Logga ut" aria-label="Logga ut" onClick={logout}><LogOut size={16}/></button></div></header>
    {phone && health}
    <div className={`workspace ${!phone && hidden.left && panel === null ? 'hide-left' : ''} ${!phone && hidden.right && !selection ? 'hide-right' : ''}`} data-view={phone ? view : undefined}><aside className="sidebar">
      {!phone && health}
      <div className="sidebar-actions"><button className="primary" onClick={() => setPanel(panel === 'device' ? null : 'device')}><Plus size={16}/> Enhet</button><button className="secondary" onClick={() => setPanel(panel === 'link' ? null : 'link')}><Cable size={16}/> Länk</button><button className="secondary" onClick={() => setPanel(panel === 'cloud' ? null : 'cloud')}><Cloud size={16}/> Moln</button><button className="secondary" onClick={() => setPanel(panel === 'server' ? null : 'server')}><Server size={16}/> Server</button></div>
      {panel === 'device' && <AddDevice onCancel={() => setPanel(null)} onDone={() => { setPanel(null); refresh() }}/>}{(panel === 'cloud' || panel === 'server') && <ExternalForm key={panel} kind={panel} onCancel={() => setPanel(null)} onDone={() => { setPanel(null); refresh() }}/>}{panel === 'alerts' && !phone && alertPanel}{panel === 'link' && topology && <AddLink topology={topology} onCancel={() => setPanel(null)} onDone={() => { setPanel(null); refresh() }}/>}
      <label className="search"><Search size={15}/><input type="search" enterKeyHint="search" placeholder="Sök enhet, IP eller namn" value={query} onChange={e => setQuery(e.target.value)} aria-label="Sök enhet"/></label>
      <div className="device-list">{filteredDevices.map(d => <button key={d.id} className={`device-list-item ${d.status === 'offline' ? 'is-offline' : ''} ${selection?.kind === 'device' && selection.id === d.id ? 'active' : ''}`} onClick={() => show({kind:'device',id:d.id})}><span className="list-device-icon"><DeviceIcon device={d} size={16}/></span><span className="device-list-text"><strong>{d.name}</strong><small className={d.os === 'external' ? '' : 'mono'}>{d.os === 'external' ? deviceKind(d) : d.address}</small>{d.location && <small className="device-list-location">{d.location}</small>}</span>{d.os !== 'external' && <span className={`status-dot ${d.status}`} title={d.status === 'offline' ? 'Svarar inte' : d.status === 'online' ? 'Svarar' : 'Väntar'}/>}</button>)}
        {!filteredDevices.length && <div className="list-empty">{topology?.devices.length ? 'Ingen enhet matchar sökningen.' : 'Lägg till en RouterOS- eller SwOS-enhet för att börja.'}</div>}</div>
      <div className="candidate-section"><div className="list-heading"><h2>Länkförslag</h2><span>{activeCandidates.length}</span></div>{activeCandidates.length ? activeCandidates.map(c => <div className="candidate" key={c.id}><div><strong>{portLabel(c.localInterfaceId)}</strong><small>→ {c.remoteName}{c.remotePort ? ` / ${c.remotePort}` : ''}</small></div><button disabled={!c.remoteDeviceId} onClick={() => accept(c)} title={c.remoteDeviceId ? 'Bekräfta länk' : 'Lägg till motparten först'}>Bekräfta</button><button className="candidate-dismiss" onClick={() => dismiss(c)} title="Neka förslaget. Det flyttas till Nekade förslag.">Neka</button></div>) : <p className="candidate-empty">Inga nya förslag.</p>}
        {dismissed.length > 0 && <div className="dismissed"><button className="dismissed-toggle" aria-expanded={showDismissed} onClick={() => setShowDismissed(!showDismissed)}><ChevronRight size={14} className={showDismissed ? 'open' : ''}/> Nekade förslag <span>{dismissed.length}</span></button>
          {showDismissed && dismissed.map(c => <div className="candidate dismissed-item" key={c.id}><div><strong>{portLabel(c.localInterfaceId)}</strong><small>→ {c.remoteName}{c.remotePort ? ` / ${c.remotePort}` : ''} · nekad {new Date(c.dismissedAt * 1000).toLocaleDateString('sv-SE')}</small></div><button onClick={() => restore(c)} title="Visa förslaget igen">Återställ</button></div>)}</div>}</div>
    </aside>{phone && <section className="phone-alerts" aria-label="Larm">{alertPanel}</section>}<main className="map-area" inert={phone && view !== 'map'}>
      {!phone && <button className="panel-toggle panel-toggle-left" title={hidden.left ? 'Visa enhetslistan' : 'Dölj enhetslistan'} aria-label={hidden.left ? 'Visa enhetslistan' : 'Dölj enhetslistan'} aria-pressed={!hidden.left} onClick={() => toggleSide('left')}>{hidden.left ? <PanelLeftOpen size={16}/> : <PanelLeftClose size={16}/>}</button>}
      <div className="map-toolbar">
        <div className="map-key" aria-label="Förklaring"><span className="key-scale" title="Länkens beläggning">{loadBands.map(b => <i key={b.max} style={{ background: b.color }} title={b.label}/>)}</span><span className="key-scale-labels"><span>0</span><span>100 %</span></span><span className="key-down"><i/> Nere</span></div>
        {!phone && topology && topology.devices.length > 0 && <button className="secondary" onClick={arrange} title="Ordna enheterna som ett träd utifrån länkarna"><Network size={15}/> Sortera karta</button>}
        {!phone && <button className="panel-toggle" title={hidden.right ? 'Visa detaljpanelen' : 'Dölj detaljpanelen'} aria-label={hidden.right ? 'Visa detaljpanelen' : 'Dölj detaljpanelen'} aria-pressed={!hidden.right} onClick={() => toggleSide('right')}>{hidden.right ? <PanelRightOpen size={16}/> : <PanelRightClose size={16}/>}</button>}
      </div>
      {error && <div className="toast-error" role="alert"><AlertTriangle size={16}/>{error}<button onClick={() => setError('')} aria-label="Stäng fel"><X size={15}/></button></div>}
      {topology && topology.devices.length ? <SelectLink.Provider value={id => show({ kind: 'link', id })}><ReactFlow key={topology.devices.map(d => d.id).join(',')} colorMode="dark" nodes={nodes} edges={edges} nodeTypes={nodeTypes} edgeTypes={edgeTypes} onNodesChange={onNodesChange} onInit={instance => { flow.current = instance; requestAnimationFrame(() => instance.fitView({ padding: 0.2 })) }} onNodeDragStop={(_, __, dragged) => savePositions(dragged.map(n => ({ id: Number(n.id), ...n.position })))} onNodeClick={(_, node) => show({kind:'device',id:Number(node.id)})} onEdgeClick={(_, edge) => show({kind:'link',id:Number(edge.id)})} onPaneClick={() => setSelection(null)} fitView fitViewOptions={{ padding: 0.2 }} minZoom={0.08} maxZoom={1.8} nodesDraggable={!phone} nodesConnectable={false} edgesReconnectable={false} proOptions={{ hideAttribution: true }}><Background color="oklch(30% .01 165)" gap={28} size={1}/><Controls showInteractive={false} showZoom={!phone}/></ReactFlow></SelectLink.Provider>
        : topology && <div className="map-empty"><TopologyMark size={30}/><h3>Kartan är tom</h3><p>Lägg till routrar och switchar med IP-adress eller DNS-namn. Portar och länkar hämtas när SNMP svarar.</p><button className="primary" onClick={() => { setPanel('device'); setView('devices') }}><Plus size={16}/> Lägg till första enheten</button></div>}
    </main><DetailPanel topology={topology || {devices:[],interfaces:[],links:[],candidates:[],dismissedCandidates:[],alarms:[],maintenanceUntil:0,serverTime:0}} selection={selection} sheet={phone ? { expanded: sheetExpanded, onExpand: setSheetExpanded } : undefined} onClose={() => setSelection(null)} onDelete={() => { setSelection(null); refresh() }} onSaved={refresh} onError={setError}/></div>
    {phone && <nav className="tabbar" aria-label="Vyer">
      <button aria-current={view === 'map' ? 'page' : undefined} onClick={() => setView('map')}><MapIcon size={20} strokeWidth={1.7}/>Karta</button>
      <button aria-current={view === 'devices' ? 'page' : undefined} onClick={() => setView('devices')}><List size={20} strokeWidth={1.7}/>Enheter{activeCandidates.length > 0 && <span className="tab-count" aria-label={`${activeCandidates.length} länkförslag`}>{activeCandidates.length}</span>}</button>
      <button aria-current={view === 'alerts' ? 'page' : undefined} className={alarmCount ? 'has-alarms' : ''} onClick={() => setView('alerts')}>{alarmCount ? <BellRing size={20} strokeWidth={1.7}/> : <Bell size={20} strokeWidth={1.7}/>}Larm{alarmCount > 0 && <span className="tab-count is-alarm" aria-label={`${alarmCount} aktiva larm`}>{alarmCount}</span>}</button>
    </nav>}
  </div>
}

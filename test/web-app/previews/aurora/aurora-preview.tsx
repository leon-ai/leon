import '@fontsource/source-sans-pro/latin-400.css'
import '@fontsource/source-sans-pro/latin-600.css'
import '@/styles/main.sass'

import { lazy, Suspense, useEffect, useRef, useState, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import {
  AURORA_CATALOG, Status, Chip, BooleanChoiceWidget, Button, ChoiceWidget,
  FormWidget, Input, Loader, PreparationStatus, PreparationWidget, Progress, Steps,
  Selection, Range, Surface, Switch, Segmented, Tabs, NumberStepper, SearchSelect,
  DataTableWidget, ComparisonWidget, CollapsibleList
} from '../../../../aurora/src/v2'
import { SidebarUpdateButton } from '@/layout/sidebar/sidebar-update-button'
import { UpdateDialog } from '@/components/update-dialog/update-dialog'
import { UpdateReleaseNotes } from '@/components/update-dialog/update-release-notes'
import { Button as AppButton } from '@/components/button'
import { Callout } from '@/components/callout/callout'
import { ArtifactFiles } from '@/components/artifact-attachments/artifact-files'
import { CopyButton } from '@/components/copy-button'
import { InputDropdown } from '@/components/input-dropdown/input-dropdown'
import { Dropdown } from '@/components/dropdown'
import { DropdownPicker } from '@/components/dropdown/dropdown-picker'
import { Input as AppInput } from '@/components/input'
import { Icon } from '@/components/icon'
import { VisualPreviewProvider } from '@/components/visual-preview/visual-preview'
import { ToastProvider, useToast } from '@/components/toast'
import { createSearchIndex, searchIndex } from '@/utils/search'
import { applyTheme, getCurrentTheme, type Theme } from '@/theme'
import { AURORA_QUERY_EXAMPLES, AURORA_GENERATED_SPEC, AURORA_CALCULATOR_SPEC, AURORA_LIGHT_SPEC, AURORA_MEMORY_SPEC, AURORA_PRESENTATION_SPEC } from '../../../fixtures/aurora'
import type { ChartData } from '../../../../aurora/src/v2/contracts/presentation'
import imageURL from '../../../../aurora/preview/public/pancakes.jpeg?url'
import documentURL from '../../../fixtures/documents/attention-is-all-you-need.pdf?url'

import './aurora-preview.sass'
import { ConnectionsPreview } from './connection-preview'
import { PREVIEW_UPDATE } from './release-preview'

const COLLECTIONS = [
  { value: 'component', label: 'Components' }, { value: 'widget', label: 'Widgets' },
  { value: 'connection', label: 'Connections' }, { value: 'generated', label: 'Generated UI' },
  { value: 'answer', label: 'Answer preview' }, { value: 'feed', label: 'Feed' },
  { value: 'startup', label: 'Desktop startup' }, { value: 'onboarding', label: 'Onboarding' },
  { value: 'oauth', label: 'OAuth sign-in' },
  { value: 'updates', label: 'Updates' }, { value: 'computer-use', label: 'Computer use' },
  { value: 'icons', label: 'Icons' },
  { value: 'logo', label: 'Logo usage' }, { value: 'sounds', label: 'Sounds' },
  { value: 'files', label: 'Files' }, { value: 'markdown', label: 'Markdown' }
] as const

type GalleryKind = typeof COLLECTIONS[number]['value']
type DemoOutcome = 'success' | 'failure' | 'pending'

const DOWNLOAD_ETA_EXAMPLES = [
  { label: 'Seconds', value: 12_000 },
  { label: 'Minutes', value: 3_582_000 },
  { label: 'Hours', value: 7_182_000 },
  { label: 'Minute boundary', value: 59_999 }
] as const
const DOWNLOAD_PREVIEW_EXTRA_FILES = 12
const FEEDBACK_EXAMPLES = [
  { type: 'success', label: 'Success' },
  { type: 'error', label: 'Error' },
  { type: 'warning', label: 'Warning' }
] as const
const SEARCH_INDEX = createSearchIndex(AURORA_CATALOG, (entry) => [entry.title, entry.description])
const GeneratedFrame = lazy(() => import('@/components/aurora-answer/generated/generated-frame'))
const ChartWidget = lazy(() => import('@/components/aurora-answer/chart-widget'))
const StartupPreview = lazy(() => import('./startup-preview'))
const OnboardingPreview = lazy(() => import('./onboarding-preview'))
const OAuthPreview = lazy(() => import('./oauth-preview'))
const UpdatesPreview = lazy(() => import('./updates-preview'))
const ComputerUsePreview = lazy(() => import('./computer-use-preview'))
const FeedPreview = lazy(() => import('./feed-preview'))
const SoundsPreview = lazy(() => import('./sounds-preview'))
const IconsPreview = lazy(() => import('./icons-preview'))
const LogoPreview = lazy(() => import('./logo-preview'))
const FilesPreview = lazy(() => import('./files-preview'))
const MarkdownPreview = lazy(() => import('./markdown-preview'))
const MONTH_DAYS = Array.from({ length: 31 }, (_, index) => ({
  value: String(index + 1), label: `Day ${index + 1}`
}))
const CHOICES = [
  { value: 'quiet', label: 'A quiet morning', description: 'A little room to think.' },
  { value: 'creative', label: 'Something creative', description: 'Try an idea and see where it goes.' },
  { value: 'outside', label: 'Time outside', description: 'Take a small break from the screen.' }
]
const ARTIFACTS = [
  { id: 'image', filename: 'Sunday pancakes.jpeg', mimeType: 'image/jpeg', url: imageURL },
  { id: 'document', filename: 'Attention is all you need.pdf', mimeType: 'application/pdf', url: documentURL }
]

function Artifacts() {
  return <ArtifactFiles title="A little inspiration" items={ARTIFACTS} />
}

function ChipDemo() {
  const [active, setActive] = useState(true)

  return <div className="aurora-actions">
    {active ? <Chip label="OpenAI" removeLabel="Remove OpenAI filter" removeIcon={<Icon name="close-line" />}
      onRemove={() => setActive(false)} /> : <Button onClick={() => setActive(true)}>Add OpenAI filter</Button>}
  </div>
}

function StatusDemo() {
  const { showToast } = useToast()

  return <div className="demo-stack">
    <div className="aurora-actions">
      <Status label="New" /><Status label="Soon" variant="secondary" />
      <Status label="Connected" variant="success" /><Status label="Failed" variant="error" />
      <Status label="Action needed" variant="warning" />
      <Status label="Small" size="sm" />
    </div>
    <div className="aurora-actions">
      {FEEDBACK_EXAMPLES.map(({ type, label }) => <Button key={type} variant="secondary" onClick={() => showToast({
        type, title: `${label} feedback`, description: 'This is a local toast preview. Nothing is sent.'
      })}>{label} toast</Button>)}
    </div>
  </div>
}

function QueryExample({ id }: { id: string }) {
  const query = Object.entries(AURORA_QUERY_EXAMPLES).find(([key]) => key === id)?.[1]

  if (!query) {
    return null
  }

  return <aside className="gallery-query" aria-label="Try in Leon">
    <div><span>Try in Leon</span><CopyButton text={query} label="Copy query" size="sm" /></div>
    <p>{query}</p>
  </aside>
}

function SubmissionDemo({ children }: { children: (submit: (value: unknown) => Promise<void>) => ReactNode }) {
  const [outcome, setOutcome] = useState<DemoOutcome>('success')
  const [receipt, setReceipt] = useState<unknown>()
  const [pending, setPending] = useState(false)
  const [revision, setRevision] = useState(0)
  const finishRef = useRef<(() => void) | null>(null)
  const mounted = useRef(false)

  useEffect(() => {
    mounted.current = true

    return () => {
      mounted.current = false
      finishRef.current?.()
    }
  }, [])

  async function submit(value: unknown): Promise<void> {
    if (outcome === 'failure') {
      throw new Error('Previewed save failure')
    }

    if (outcome === 'pending') {
      setPending(true)
      await new Promise<void>((resolve) => {
        finishRef.current = resolve
      })
      finishRef.current = null
    }

    if (mounted.current) {
      setPending(false)
      setReceipt(value)
    }
  }

  return <div className="demo-stack">
    <div key={revision}>{children(submit)}</div>
    <div className="demo-controls">
      <label>Preview result <select value={outcome} disabled={pending}
        onChange={(event) => setOutcome(event.target.value as DemoOutcome)}>
        <option value="success">Success</option>
        <option value="failure">Failure</option>
        <option value="pending">Pending</option>
      </select></label>
      {pending ? <Button variant="secondary" onClick={() => finishRef.current?.()}>Finish save</Button> : (
        <Button onClick={() => {
          setReceipt(undefined)
          setRevision((value) => value + 1)
        }}>Reset example</Button>
      )}
    </div>
    {receipt !== undefined && <output className="demo-receipt" aria-label="Submitted values">{JSON.stringify(receipt, null, 2)}</output>}
  </div>
}

function PreparationDemo() {
  const [status, setStatus] = useState(PreparationStatus.Downloading)
  const [completed, setCompleted] = useState(36)
  const [knownSize, setKnownSize] = useState(true)
  const [etaMs, setEtaMs] = useState<number>(DOWNLOAD_ETA_EXAMPLES[0].value)
  const [moreFiles, setMoreFiles] = useState(false)
  const details = {
    [PreparationStatus.Preparing]: 'Checking the files I need…',
    [PreparationStatus.Downloading]: 'Downloading the speech model',
    [PreparationStatus.Ready]: 'The files are ready.',
    [PreparationStatus.Failed]: 'I couldn’t finish the download. You can try again.',
    [PreparationStatus.Cancelled]: 'Download cancelled.'
  }

  return <div className="demo-stack">
    <PreparationWidget title="Getting things ready" status={status} detail={details[status]}
      {...(status === PreparationStatus.Downloading ? { completed, total: 100 } : {})}
      onCancel={() => setStatus(PreparationStatus.Cancelled)} onRetry={() => setStatus(PreparationStatus.Downloading)} />
    <PreparationWidget title="File downloads" status={status} detail={details[status]} downloads={[
      { id: 'configuration', fileName: 'config.json', status: 'complete',
        downloadedBytes: 1_000, totalBytes: 1_000, etaMs: null },
      { id: 'model', fileName: 'model.safetensors', status: status === PreparationStatus.Ready ? 'complete'
        : status === PreparationStatus.Failed ? 'failed' : status === PreparationStatus.Cancelled ? 'cancelled'
          : status === PreparationStatus.Preparing ? 'queued' : 'downloading',
      downloadedBytes: completed * 1_000_000, totalBytes: knownSize ? 100 * 1_000_000 : null, etaMs: knownSize ? etaMs : null,
      ...(status === PreparationStatus.Failed ? { error: details[status] } : {}) },
      { id: 'vocabulary', fileName: 'vocabulary.json', status: status === PreparationStatus.Ready ? 'complete'
        : status === PreparationStatus.Cancelled ? 'cancelled' : 'queued',
      downloadedBytes: 0, totalBytes: null, etaMs: null },
      ...(moreFiles ? Array.from({ length: DOWNLOAD_PREVIEW_EXTRA_FILES }, (_, index) => ({
        id: `model-part-${index + 1}`,
        fileName: `model-part-${index + 1}.safetensors`,
        status: 'queued' as const,
        downloadedBytes: 0,
        totalBytes: null,
        etaMs: null
      })) : [])
    ]} onCancel={() => setStatus(PreparationStatus.Cancelled)} onRetry={() => setStatus(PreparationStatus.Downloading)} />
    <div className="demo-controls">
      <label>Preview state <select value={status} onChange={(event) => setStatus(event.target.value as PreparationStatus)}>
        {Object.values(PreparationStatus).map((value) => <option key={value} value={value}>{value}</option>)}
      </select></label>
      <label>Measured progress <input aria-label="Measured progress" type="range" min={0} max={100}
        value={completed} onChange={(event) => setCompleted(Number(event.target.value))} /></label>
      <label><input type="checkbox" checked={knownSize}
        onChange={(event) => setKnownSize(event.target.checked)} />Known file size</label>
      <label>Remaining time <select value={etaMs} onChange={(event) => setEtaMs(Number(event.target.value))}>
        {DOWNLOAD_ETA_EXAMPLES.map((example) => <option key={example.value} value={example.value}>{example.label}</option>)}
      </select></label>
      <label><input type="checkbox" checked={moreFiles}
        onChange={(event) => setMoreFiles(event.target.checked)} />More download files</label>
    </div>
  </div>
}

function ButtonDemo() {
  const [layout, setLayout] = useState('cards')
  const [selected, setSelected] = useState(false)
  const [disabled, setDisabled] = useState(true)
  const [showUpdate, setShowUpdate] = useState(false)

  return <div className="demo-stack">
    <div className="aurora-actions">
      <Button variant="primary">Continue</Button><Button variant="secondary">Save for later</Button>
      <Button>Not now</Button><Button variant="danger">Delete</Button>
    </div>
    <div className="aurora-actions">
      <Button variant="primary" loading>Saving…</Button><Button variant="secondary" disabled>Unavailable</Button>
      <Button ariaPressed={selected} icon={<Icon name="pushpin-line" selected={selected} morph />}
        onClick={() => setSelected((value) => !value)}>{selected ? 'Pinned' : 'Pin'}</Button>
      <CopyButton text="A little more than words." label="Copy example" />
      <AppButton compact feedback="color" iconName="more-2" ariaLabel="Compact action" />
      <SidebarUpdateButton ready onClick={() => setShowUpdate(true)} />
      <SidebarUpdateButton onClick={() => setShowUpdate(true)} />
    </div>
    <div className="aurora-actions">
      <Button variant="primary" disabled={disabled}>Ready when you are</Button>
      <Button variant="secondary" onClick={() => setDisabled((value) => !value)}>Toggle availability</Button>
      <DropdownDemo />
      <DropdownPicker label="Layout" value={layout} onChange={setLayout}
        options={[{ value: 'cards', label: 'Cards' }, { value: 'list', label: 'List' }]} />
      <Button variant="secondary" onClick={() => setShowUpdate(true)}>Preview release notes</Button>
    </div>
    <UpdateDialog check={PREVIEW_UPDATE} open={showUpdate}
      onClose={() => setShowUpdate(false)} onAfterClose={() => undefined} onUpdate={() => setShowUpdate(false)} />
  </div>
}

function DropdownDemo() {
  const [selected, setSelected] = useState('Notes')

  return <Dropdown contentLabel="Choose a view" items={[
    { iconName: 'lightbulb', label: 'Ideas' },
    { iconName: 'folder', label: 'Notes' },
    { iconName: 'folder', label: 'Project planning notes and useful references for later' }
  ].map((item) => ({ ...item, selected: item.label === selected, onSelect: () => setSelected(item.label) }))}>
    {(open, contentId) => <AppButton iconName="folder" ariaExpanded={open} ariaHasPopup="menu"
      ariaControls={open ? contentId : undefined}>Choose a view</AppButton>}
  </Dropdown>
}

function InputDropdownDemo() {
  const [value, setValue] = useState('Ideas')

  return <InputDropdown label="Browse suggestions" value={value} onChange={setValue}
    content={(close) => <>
      <div className="input-dropdown-list">{['Ideas', 'Notes', 'Projects'].map((name) => <button key={name}
        type="button" className="dropdown-item" onClick={() => setValue(name)}>
        <Icon name="folder-line" className="dropdown-item-icon" /><span>{name}</span>
      </button>)}</div>
      <footer className="input-dropdown-footer"><Button variant="secondary" onClick={close}>Keep this choice</Button></footer>
    </>} />
}

function SelectionDemo() {
  const [selected, setSelected] = useState(false)

  return <div className="demo-stack">
    <Selection multiple label="Leave a little room for a new idea" checked={selected}
      onChange={(event) => setSelected(event.target.checked)} />
    <Selection multiple label="Kept for later" defaultChecked disabled />
    <Selection name="selection-example" label="A gentle pace" defaultChecked />
    <Selection name="selection-example" label="A focused afternoon" />
  </div>
}

function ChartDemo(props: ChartData) {
  const [kind, setKind] = useState(props.kind)

  return <div className="demo-stack">
    <Segmented label="Chart type" value={kind} options={[
      { value: 'bar', label: 'Bar' }, { value: 'line', label: 'Line' }, { value: 'pie', label: 'Pie' }
    ]} onValueChange={(value) => {
      if (value === 'bar' || value === 'line' || value === 'pie') {
        setKind(value)
      }
    }} />
    <Suspense fallback={<Loader size="sm" />}><ChartWidget {...props} kind={kind} /></Suspense>
  </div>
}

function formExample(submit: (value: unknown) => Promise<void>) {
  return <FormWidget title="Make room for a small project" onSubmit={submit} fields={[
    { name: 'name', label: 'Project name', type: 'text', required: true, placeholder: 'A little idea' },
    { name: 'pace', label: 'Pace', type: 'select', required: true, options: [
      { value: 'gentle', label: 'A gentle pace' }, { value: 'focused', label: 'A focused afternoon' }
    ] },
    { name: 'time', label: 'Time of day', type: 'select', options: [
      { value: 'morning', label: 'Morning' }, { value: 'evening', label: 'Evening' }
    ] },
    { name: 'notes', label: 'Anything else?', type: 'textarea', placeholder: 'There is no rush.' }
  ]} />
}

function Example({ id }: { id: string }) {
  const spec = id === 'reading-dashboard' ? AURORA_GENERATED_SPEC :
    id === 'savings-calculator' ? AURORA_CALCULATOR_SPEC : id === 'light-explorer' ? AURORA_LIGHT_SPEC :
      id === 'memory-map' ? AURORA_MEMORY_SPEC : undefined
  const [state, setState] = useState<Record<string, unknown>>({})
  const [receipt, setReceipt] = useState<unknown>()
  const [selected, setSelected] = useState<string[]>([])
  const presentation = AURORA_PRESENTATION_SPEC.elements[id]
  if (presentation?.type === 'DataTable') {
    return <DataTableWidget {...presentation.props} />
  }
  if (presentation?.type === 'Comparison') {
    return <ComparisonWidget {...presentation.props} />
  }
  if (presentation?.type === 'Chart') {
    return <ChartDemo {...presentation.props} />
  }
  const generated = spec?.elements[spec.root]
  if (generated?.type === 'Generated') {
    return <><Suspense fallback={<Loader size="sm" />}>
      <GeneratedFrame node={generated} initialState={state} onStateChange={setState} submitted={receipt !== undefined}
        onSubmit={async (values) => { setReceipt(values) }} />
    </Suspense>
    {receipt !== undefined && <output aria-label="Submitted values">{JSON.stringify(receipt)}</output>}</>
  }
  switch (id) {
    case 'button':
      return <ButtonDemo />
    case 'status':
      return <StatusDemo />
    case 'chip':
      return <ChipDemo />
    case 'callout':
      return <div className="demo-stack">
        <Callout>I use your workspace brief and relevant folder content to keep help grounded in what you are working on.</Callout>
        <Callout variant="warning">This folder is unavailable. I can use it again when it is reconnected.</Callout>
        <Callout variant="danger">Removing this connection stops my access until you reconnect it.</Callout>
      </div>
    case 'input':
      return <div className="demo-stack">
        <form onSubmit={(event) => {
          event.preventDefault()
          event.currentTarget.reset()
        }}>
          <Input ariaLabel="A short title" placeholder="Give it a title"
            action={<Button variant="primary" type="submit">Clear</Button>} />
        </form>
        <Input size="small" ariaLabel="A small idea" placeholder="What’s on your mind?" />
        <Input ariaLabel="A longer note" multiline placeholder="A little more room…" /><InputDropdownDemo /></div>
    case 'selection':
      return <SelectionDemo />
    case 'range':
      return <Range aria-label="A little room to adjust" min={0} max={100} defaultValue={40} />
    case 'switch':
      return <Switch label="A little background music" defaultChecked />
    case 'segmented':
      return <div className="aurora-actions">
        <Segmented label="A pace for today" defaultValue="gentle" options={[
          { value: 'gentle', label: 'Gentle' }, { value: 'focused', label: 'Focused' }
        ]} />
        <Segmented size="sm" label="Break length" defaultValue="short" options={[
          { value: 'short', label: 'Short' }, { value: 'long', label: 'Long' }
        ]} />
      </div>
    case 'tabs':
      return <Tabs label="Project views" items={[
        { value: 'ideas', label: 'Ideas', content: <p>A little room to explore.</p> },
        { value: 'notes', label: 'Notes', content: <p>Keep the useful pieces together.</p> }
      ]} />
    case 'number-stepper':
      return <NumberStepper label="Reading minutes" defaultValue="30" min={0} max={60} step={5} />
    case 'search-select':
      return <div className="demo-stack"><SearchSelect label="Choose a moment" options={CHOICES} />
        <SearchSelect label="Day of the month" options={MONTH_DAYS} />
        <SearchSelect label="Make room for" multiple options={CHOICES} value={selected} onValueChange={setSelected} />
        <output aria-label="Selected moments">{selected.join(', ')}</output></div>
    case 'loader':
      return <div className="aurora-actions"><Loader size="xs" label="A moment…" /><Loader size="sm" label="Getting ready…" /><Loader size="md" label="Getting things ready…" /></div>
    case 'steps':
      return <Steps label="Setup progress" current="profile" steps={[
        { id: 'server', label: 'Server' }, { id: 'profile', label: 'Profile' }, { id: 'ready', label: 'Ready' }
      ]} />
    case 'progress':
      return <div className="demo-stack"><Progress label="Preparing a workspace" /><Progress label="Files downloaded" value={64} /></div>
    case 'collapsible-list': {
      const { tag, title, version, date, highlights, changelog } = PREVIEW_UPDATE.release

      return <CollapsibleList
        collapsedLabel="Show release notes"
        expandedLabel="Hide release notes"
        chevron={<Icon name="arrow-right-s-line" />}
      >
        <UpdateReleaseNotes id={tag} title={title} version={version} date={date}
          summary={highlights} changelog={changelog} />
      </CollapsibleList>
    }
    case 'surface':
      return <Surface title="A place for your ideas" description="Small pieces can make something useful."
        footer={<Button variant="primary">Keep this idea</Button>}><p>Start wherever feels right.</p></Surface>
    case 'boolean':
      return <SubmissionDemo>{(submit) => <BooleanChoiceWidget title="Keep this idea for later?" onSubmit={submit} />}</SubmissionDemo>
    case 'single-choice':
      return <SubmissionDemo>{(submit) => <ChoiceWidget title="What sounds good?" options={CHOICES} onSubmit={submit} />}</SubmissionDemo>
    case 'multi-choice':
      return <SubmissionDemo>{(submit) => <ChoiceWidget title="Make a little space for…" options={CHOICES} multiple onSubmit={submit} />}</SubmissionDemo>
    case 'form':
      return <SubmissionDemo>{formExample}</SubmissionDemo>
    case 'preparation':
      return <PreparationDemo />
    case 'artifacts':
      return <Artifacts />
    default:
      return null
  }
}

function App() {
  const [kind, setKind] = useState<GalleryKind>('component')
  const [query, setQuery] = useState('')
  const [theme, setTheme] = useState<Theme>(getCurrentTheme)
  const [narrow, setNarrow] = useState(false)
  const results = searchIndex(SEARCH_INDEX, query).filter(({ item }) => item.kind === kind)
  const searchable = kind === 'component' || kind === 'widget' || kind === 'generated'
  const content = kind === 'startup' ? <StartupPreview /> : kind === 'onboarding' ? <OnboardingPreview />
    : kind === 'oauth' ? <OAuthPreview theme={theme} />
    : kind === 'updates' ? <UpdatesPreview /> : kind === 'feed' ? <FeedPreview /> : kind === 'files' ? <FilesPreview />
    : kind === 'computer-use' ? <ComputerUsePreview />
    : kind === 'markdown' ? <MarkdownPreview /> : kind === 'icons' ? <IconsPreview />
      : kind === 'logo' ? <LogoPreview /> : kind === 'sounds' ? <SoundsPreview /> : null

  return <ToastProvider><VisualPreviewProvider><main className="aurora-gallery">
    <header className="aurora-gallery-header">
      <div><p className="gallery-eyebrow">Leon’s visual language</p><h1>Aurora <span>2.0</span></h1>
        <p className="gallery-intro">A little more than words. A quiet space to explore, choose and create.</p></div>
      <div className="aurora-actions">
        <AppButton iconName={theme === 'dark' ? 'sun' : 'moon'} tooltipMessage={`Apply ${theme === 'dark' ? 'light' : 'dark'} theme`}
          onClick={() => {
            const next = theme === 'dark' ? 'light' : 'dark'
            setTheme(next)
            void applyTheme(next)
          }} />
        <Button ariaPressed={narrow} onClick={() => setNarrow((value) => !value)}>Narrow preview</Button>
      </div>
    </header>
    <div className="gallery-toolbar">
      <nav aria-label="Aurora collection" className="aurora-actions">
        {COLLECTIONS.map(({ value, label }) => <Button key={value}
          ariaPressed={kind === value} variant={kind === value ? 'secondary' : 'ghost'}
          onClick={() => setKind(value)}>{label}</Button>)}
      </nav>
      {searchable && <AppInput ariaLabel="Find a component or widget" type="search" iconName="search"
        placeholder="Find something…" value={query} onChange={(event) => setQuery(event.target.value)} />}
    </div>
    <p className="gallery-notice">Interactive local examples. Nothing here is sent to Leon or an AI provider.</p>
    {kind === 'widget' && <p className="gallery-notice">Copy a query into a session to try it with Leon. He chooses the presentation; the result may differ from these examples.</p>}
    {content ? <div className={`preview-content${narrow ? ' gallery-narrow' : ''}`}>
      <Suspense fallback={<Loader size="sm" label="Opening examples…" />}>{content}</Suspense>
    </div> : kind === 'connection' ? <div className={`connections-example${narrow ? ' gallery-narrow' : ''}`}><ConnectionsPreview /></div> : kind === 'answer' ? <section aria-label="Visual answer preview" className={`answer-example${narrow ? ' gallery-narrow' : ''}`}>
      <p>A slow Sunday sounds lovely. Here’s a little inspiration for the morning.</p>
      <Artifacts />
      <p>You could make breakfast, then leave a little time for something you enjoy.</p>
      <Example id="single-choice" />
      <p className="gallery-notice">An example of ordered answer content—not a connected agent response.</p>
    </section> : <div className={`gallery-grid${narrow ? ' gallery-narrow' : ''}`}>
      {results.map(({ item }) => <section className="gallery-example" aria-label={item.title} key={item.id}>
        <header><h2>{item.title}</h2><p>{item.description}</p></header><Example id={item.id} />
        <QueryExample id={item.id} />
      </section>)}
      {results.length === 0 && <p role="status">Nothing here yet. Try another word.</p>}
    </div>}
    <footer className="gallery-notice">Made for Leon’s pace. Native controls, local assets and shared design tokens.</footer>
  </main></VisualPreviewProvider></ToastProvider>
}

createRoot(document.getElementById('aurora-preview')!).render(<App />)

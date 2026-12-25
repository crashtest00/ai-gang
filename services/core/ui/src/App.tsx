import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { GateError, onGate, type Gate } from './platform/api';
import { readDecisions } from './platform/decisions';
import { readMe, refusalText } from './platform/library';
import { formatRoute, parseHash, useRoute, type ViewName } from './route';
import { Overview } from './views/Overview';
import { TaskView } from './views/TaskView';
import { DocumentView } from './views/DocumentView';
import { DecisionCard } from './views/decisions/DecisionCard';
import { DecisionsView } from './views/decisions/DecisionsView';
import { OntologyView } from './views/ontology/OntologyView';
import { WorkflowView } from './views/workflow/WorkflowView';
import { PrototypeView } from './views/prototypes/PrototypeView';
import { WorkItemModal } from './components/WorkItemModal';

/** Django's admin, one click from every view (UI Core Views REQ-03). */
const ADMIN_HREF = '/django-admin/';
/** v9.1's log-out page; confirming there ends the session. */
const LOGOUT_HREF = '/accounts/logout/';

const VIEWS: { view: ViewName; label: string }[] = [
  { view: 'overview', label: 'Overview' },
  { view: 'tasks', label: 'Tasks' },
  { view: 'decisions', label: 'Decisions' },
  { view: 'documents', label: 'Documents' },
  { view: 'graph', label: 'Ontology' },
  { view: 'workflow', label: 'Workflow' },
  { view: 'prototypes', label: 'Prototypes' },
];

/** What shows instead of every view when Core names a gate (REQ-02): one link, or the refusal and the log-out link. */
function GatePage({ gate }: { gate: Gate }) {
  return (
    <main className="flex h-full items-center justify-center bg-background p-6">
      <div className="max-w-[480px] rounded-control border border-border bg-surface p-6">
        {gate.kind === 'login' && (
          <a href={gate.href} className="score-ui text-primary">
            Log in to Vertair
          </a>
        )}
        {gate.kind === 'enrol' && (
          <a href={gate.href} className="score-ui text-primary">
            Set up your second factor
          </a>
        )}
        {gate.kind === 'forbidden' && (
          <>
            <p role="alert" className="m-0 mb-4 text-destructive">
              {gate.error}
            </p>
            <a href={LOGOUT_HREF} className="score-ui text-primary">
              Log out
            </a>
          </>
        )}
      </div>
    </main>
  );
}

/** The shell (REQ-03): navigation with the current view marked, the person's name, the admin link and log-out. */
export default function App() {
  const [route, go] = useRoute();
  const [username, setUsername] = useState<string | null>(null);
  const [gate, setGate] = useState<Gate | null>(null);
  const [error, setError] = useState<string | null>(null);
  // The document view stays mounted once opened, so unsaved edits survive a visit to another view.
  const [documentsOpened, setDocumentsOpened] = useState(route.view === 'documents');

  useEffect(() => onGate(setGate), []);
  useEffect(() => {
    let live = true;
    readMe().then(
      (me) => live && setUsername(me.username),
      (e) => {
        if (!live) return;
        if (e instanceof GateError) setGate(e.gate);
        else setError(refusalText(e));
      },
    );
    return () => {
      live = false;
    };
  }, []);
  useEffect(() => {
    if (route.view === 'documents') setDocumentsOpened(true);
  }, [route.view]);
  // How many decisions wait for the person, across all projects (Decision Card REQ-03): read when the page loads, when the view changes and after an answer.
  const [answers, setAnswers] = useState(0);
  const onAnswered = useCallback(() => setAnswers((n) => n + 1), []);
  const [waiting, setWaiting] = useState<number | null>(null);
  const signedIn = username !== null;
  useEffect(() => {
    if (!signedIn) return;
    let live = true;
    readDecisions({ assignee: 'me' }).then(
      (decisions) => live && setWaiting(decisions.filter((d) => d.outcome === 'open').length),
      // An unknown number shows as none, never as zero.
      () => live && setWaiting(null),
    );
    return () => {
      live = false;
    };
  }, [signedIn, route.view, answers]);
  // The view behind the work item modal is out of reach of keyboard and pointer while the modal is open (Work Item Modal REQ-01).
  const shell = useRef<HTMLDivElement>(null);
  const modalOpen = route.item !== undefined && username !== null && gate === null;
  useLayoutEffect(() => {
    shell.current?.toggleAttribute('inert', modalOpen);
  }, [modalOpen]);
  const { item: openItem } = route;
  // When the view changes, the current link is brought into sight by scrolling the list of links only, never the page (BF-091).
  const nav = useRef<HTMLElement>(null);
  useEffect(() => {
    const list = nav.current;
    const link = list?.querySelector<HTMLElement>('[aria-current="page"]');
    // jsdom has no layout and no scrollTo on elements.
    if (!list || !link || typeof list.scrollTo !== 'function') return;
    list.scrollTo({ left: link.offsetLeft - (list.clientWidth - link.offsetWidth) / 2, behavior: 'smooth' });
  }, [route.view, username]);
  const closeItem = useCallback(() => go({ ...parseHash(window.location.hash), item: undefined }), [go]);

  if (gate !== null) return <GatePage gate={gate} />;
  if (username === null) {
    return (
      <main className="flex h-full items-center justify-center bg-background p-6">
        {error === null ? <p className="text-muted-foreground">Loading…</p> : <p role="alert" className="text-destructive">{error}</p>}
      </main>
    );
  }

  return (
    <>
      <div ref={shell} className="flex h-full w-full flex-col overflow-hidden bg-background font-sans text-foreground">
        {/* Narrower than 768 pixels the header has two rows: the name and the account links, then the view links, which scroll sideways (BF-091). */}
        <header className="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-1 bg-inverse px-4 py-2 text-on-inverse md:flex-nowrap md:gap-x-6 md:px-6">
          <span className="score-subheading shrink-0">Vertair</span>
          <nav ref={nav} aria-label="Views" className="relative order-last flex min-w-0 basis-full gap-1 overflow-x-auto md:order-none md:basis-auto">
            {VIEWS.map(({ view, label }) => {
              const current = route.view === view;
              return (
                <a
                  key={view}
                  href={formatRoute(view === 'tasks' ? { view, mine: false } : view === 'decisions' ? { view, mine: true, closed: false } : { view })}
                  aria-current={current ? 'page' : undefined}
                  className={`score-ui shrink-0 whitespace-nowrap rounded-control px-3 py-1 no-underline ${current ? 'bg-on-inverse text-inverse' : 'text-on-inverse-soft hover:text-on-inverse'}`}
                >
                  {label}
                  {view === 'decisions' && waiting !== null && (
                    <>
                      {' '}
                      <span data-field="waiting" className="ml-1 tabular-nums">
                        {waiting}
                      </span>
                      <span className="sr-only"> waiting for your answer</span>
                    </>
                  )}
                </a>
              );
            })}
          </nav>
          <span className="flex-1" />
          <span className="score-ui min-w-0 truncate" aria-label="Signed in as">
            {username}
          </span>
          <a href={ADMIN_HREF} className="score-ui shrink-0 whitespace-nowrap text-cobalt-light">
            Admin
          </a>
          <a href={LOGOUT_HREF} className="score-ui shrink-0 whitespace-nowrap text-cobalt-light">
            Log out
          </a>
        </header>
        <main className="min-h-0 flex-1 overflow-auto">
          {route.view === 'overview' && <Overview username={username} />}
          {route.view === 'tasks' && <TaskView route={route} go={go} />}
          {route.view === 'decisions' && <DecisionsView route={route} go={go} answers={answers} />}
          {route.view === 'graph' && <OntologyView route={route} go={go} />}
          {route.view === 'workflow' && <WorkflowView route={route} go={go} />}
          {route.view === 'prototypes' && <PrototypeView route={route} go={go} />}
          {documentsOpened && (
            <div hidden={route.view !== 'documents'} className="h-full">
              <DocumentView username={username} openRef={route.view === 'documents' ? route.ref : undefined} go={go} active={route.view === 'documents' && !modalOpen} />
            </div>
          )}
        </main>
      </div>
      {openItem !== undefined && <WorkItemModal key={openItem} itemId={openItem} username={username} onClose={closeItem} onAnswered={onAnswered} card={DecisionCard} />}
    </>
  );
}

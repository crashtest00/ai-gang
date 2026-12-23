// The vocabulary panel (Ontology View REQ-06): the built-in profile's classes as a tree by rdfs:subClassOf, and its
// properties with their kind, parent properties, and domain and range where the profile declares them. Selecting a
// class limits the graph view's search to its instances. The vocabulary is read-only.
import type { Profile, ProfileProperty } from '../../platform/semantics';
import { classTree, compact, termLabel, type ClassBranch } from './vocabulary';

const KIND_NAMES: Record<ProfileProperty['kind'], string> = { object: 'object property', datatype: 'datatype property', property: 'property' };

function Branch({ branch, profile, selected, onSelectClass }: { branch: ClassBranch; profile: Profile; selected?: string; onSelectClass: (iri: string) => void }) {
  const { cls } = branch;
  return (
    <li>
      <button
        type="button"
        aria-pressed={selected === cls.iri}
        title={cls.comment ?? undefined}
        onClick={() => onSelectClass(cls.iri)}
        className={`text-left ${selected === cls.iri ? 'font-semibold text-primary' : 'text-foreground'}`}
      >
        {cls.label ?? compact(cls.iri)} <span className="text-[11px] text-muted-foreground">{compact(cls.iri)}</span>
      </button>
      {branch.children.length > 0 && (
        <ul className="m-0 list-none border-l border-border pl-3">
          {branch.children.map((b) => (
            <Branch key={b.cls.iri} branch={b} profile={profile} selected={selected} onSelectClass={onSelectClass} />
          ))}
        </ul>
      )}
    </li>
  );
}

function names(profile: Profile, iris: string[]): string {
  return iris.map((i) => termLabel(profile, i)).join(', ');
}

export function VocabularyPanel({ profile, selected, onSelectClass }: { profile: Profile; selected?: string; onSelectClass: (iri: string) => void }) {
  return (
    <section aria-label="Vocabulary" className="flex flex-col gap-3 text-[13px]">
      <p className="m-0 text-muted-foreground">The vocabulary ships with Vertair and is not edited here.</p>
      <div>
        <h3 className="score-subheading m-0 mb-1">Classes</h3>
        <ul aria-label="Classes" className="m-0 list-none p-0">
          {classTree(profile).map((b) => (
            <Branch key={b.cls.iri} branch={b} profile={profile} selected={selected} onSelectClass={onSelectClass} />
          ))}
        </ul>
      </div>
      <div>
        <h3 className="score-subheading m-0 mb-1">Properties</h3>
        <ul aria-label="Properties" className="m-0 flex list-none flex-col gap-1 p-0">
          {profile.properties.map((p) => (
            <li key={p.iri} aria-label={`Property ${p.label ?? compact(p.iri)}`} title={p.comment ?? undefined}>
              <span>{p.label ?? compact(p.iri)}</span> <span className="text-[11px] text-muted-foreground">{compact(p.iri)}</span>
              <span className="block text-[12px] text-muted-foreground">
                <span data-field="kind">{KIND_NAMES[p.kind]}</span>
                {p.subPropertyOf.length > 0 && <span data-field="parents">; under {names(profile, p.subPropertyOf)}</span>}
                {p.domain.length > 0 && <span data-field="domain">; domain {names(profile, p.domain)}</span>}
                {p.range.length > 0 && <span data-field="range">; range {names(profile, p.range)}</span>}
              </span>
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}

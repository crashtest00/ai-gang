// The SPARQL queries the ontology view sends through Core's query relay (Ontology View REQ-04, REQ-05). Every query
// carries a LIMIT, and the paged read orders by IRI so that its pages are stable. The view never reads the whole graph:
// it reads one node, one page of a node's neighbours, one search, or the source references of one statement.
//
// A statement lives in a named graph whose metadata gives its category and source references (`?g aig:category`,
// `?g aig:sourceReference`), so each query reaches a statement's category through its graph.

export const AIG = 'urn:vertair:ontology:';
export const RDF = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#';
export const RDF_TYPE = `${RDF}type`;

/** How many neighbours one page reads. */
export const PAGE_SIZE = 25;
/** How many matches one search reads. */
export const SEARCH_LIMIT = 25;
/** How many rows a node's own read, or a statement's source references, may take. */
export const NODE_LIMIT = 50;
export const SOURCES_LIMIT = 100;

const PREFIXES = `PREFIX aig: <${AIG}>\nPREFIX rdf: <${RDF}>\n`;

/** An IRI written into a query, refused when it holds a character an IRI reference may not. */
export function iriTerm(iri: string): string {
  if (iri === '' || /[\u0000- <>"{}|^`\\]/.test(iri)) throw new Error(`Not an IRI: ${iri}`);
  return `<${iri}>`;
}

/** A string literal written into a query, with its quotes, backslashes and line breaks escaped. */
export function literalTerm(text: string): string {
  return `"${text.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n').replace(/\r/g, '\\r').replace(/\t/g, '\\t')}"`;
}

/**
 * The nodes whose `aig:title` or `aig:localIdentifier` holds `term`, ignoring case (REQ-04), limited to the instances
 * of `classIri` when one is given (REQ-06). A diagnostic also states a local identifier, the one it is about; it is
 * not a node a person starts from, so it is left out.
 */
export function searchQuery(term: string, classIri?: string): string {
  return `# Ontology view: search
${PREFIXES}SELECT DISTINCT ?node ?label WHERE {
  VALUES ?term { ${literalTerm(term)} }
  { ?node aig:title ?label } UNION { ?node aig:localIdentifier ?label }
  FILTER(CONTAINS(LCASE(STR(?label)), LCASE(?term)))
  FILTER NOT EXISTS { ?node rdf:type aig:Diagnostic }${classIri === undefined ? '' : `\n  ?node rdf:type ${iriTerm(classIri)} .`}
}
ORDER BY ?node ?label
LIMIT ${SEARCH_LIMIT}
`;
}

/** One node: each type and the category of the statement that types it, and the names it carries. */
export function nodeQuery(iri: string): string {
  return `# Ontology view: node
${PREFIXES}SELECT ?type ?category ?title ?local ?documentIdentifier ?text WHERE {
  VALUES ?focus { ${iriTerm(iri)} }
  OPTIONAL { GRAPH ?g { ?focus rdf:type ?type } ?g aig:category ?category }
  OPTIONAL { ?focus aig:title ?title }
  OPTIONAL { ?focus aig:localIdentifier ?local }
  OPTIONAL { ?focus aig:documentIdentifier ?documentIdentifier }
  OPTIONAL { ?focus aig:claimText ?text }
}
ORDER BY ?type ?category
LIMIT ${NODE_LIMIT}
`;
}

/**
 * A node's statements to and from other nodes, one row per direction, property, neighbour and category. A type is
 * drawn as the node's class and a category as the statement's style, so neither is an edge.
 */
function edges(iri: string): string {
  return `VALUES ?focus { ${iriTerm(iri)} }
      { GRAPH ?g { ?focus ?property ?neighbour } BIND("out" AS ?direction) }
      UNION
      { GRAPH ?g { ?neighbour ?property ?focus } BIND("in" AS ?direction) }
      FILTER(isIRI(?neighbour))
      FILTER(?property NOT IN (rdf:type, aig:category))
      ?g aig:category ?category .`;
}

/**
 * One page of a node's neighbours, ordered by neighbour IRI, then property, direction and category, with the count of
 * every neighbour row so the view can say how many it has not drawn. A page past the last returns the count alone.
 */
export function neighboursQuery(iri: string, offset: number): string {
  if (!Number.isInteger(offset) || offset < 0) throw new Error(`Not a page offset: ${offset}`);
  return `# Ontology view: neighbours
${PREFIXES}SELECT ?total ?direction ?property ?neighbour ?category ?types ?title ?local ?documentIdentifier ?text WHERE {
  {
    SELECT (COUNT(*) AS ?total) WHERE {
      SELECT DISTINCT ?direction ?property ?neighbour ?category WHERE {
      ${edges(iri)}
      }
    }
  }
  OPTIONAL {
    SELECT ?direction ?property ?neighbour ?category (GROUP_CONCAT(DISTINCT STR(?type); separator=" ") AS ?types)
           (SAMPLE(?t) AS ?title) (SAMPLE(?l) AS ?local) (SAMPLE(?d) AS ?documentIdentifier) (SAMPLE(?c) AS ?text) WHERE {
      {
        SELECT DISTINCT ?direction ?property ?neighbour ?category WHERE {
      ${edges(iri)}
        }
        ORDER BY ?neighbour ?property ?direction ?category
        LIMIT ${PAGE_SIZE}
        OFFSET ${offset}
      }
      OPTIONAL { ?neighbour rdf:type ?type }
      OPTIONAL { ?neighbour aig:title ?t }
      OPTIONAL { ?neighbour aig:localIdentifier ?l }
      OPTIONAL { ?neighbour aig:documentIdentifier ?d }
      OPTIONAL { ?neighbour aig:claimText ?c }
    }
    GROUP BY ?direction ?property ?neighbour ?category
  }
}
ORDER BY ?neighbour ?property ?direction ?category
LIMIT ${PAGE_SIZE}
`;
}

/** A statement, or (without an object) every statement of a subject and property, whose sources the panel shows. */
export interface StatementPattern {
  subject: string;
  property: string;
  object?: string;
}

/** The category and source references of each graph that holds the statement (REQ-05). */
export function sourcesQuery(pattern: StatementPattern): string {
  const values =
    pattern.object === undefined
      ? `VALUES (?subject ?property) { (${iriTerm(pattern.subject)} ${iriTerm(pattern.property)}) }`
      : `VALUES (?subject ?property ?object) { (${iriTerm(pattern.subject)} ${iriTerm(pattern.property)} ${iriTerm(pattern.object)}) }`;
  return `# Ontology view: sources
${PREFIXES}SELECT DISTINCT ?category ?source ?artifact ?lineStart ?lineEnd ?coreRecord ?sourceOwner ?recordClass ?recordId ?recordField WHERE {
  ${values}
  GRAPH ?g { ?subject ?property ?object }
  ?g aig:category ?category .
  OPTIONAL {
    ?g aig:sourceReference ?source .
    OPTIONAL { ?source aig:artifactId ?artifact }
    OPTIONAL { ?source aig:lineStart ?lineStart }
    OPTIONAL { ?source aig:lineEnd ?lineEnd }
    OPTIONAL { ?source aig:coreRecord ?coreRecord }
    OPTIONAL { ?source aig:sourceOwner ?sourceOwner }
    OPTIONAL { ?source aig:recordClass ?recordClass }
    OPTIONAL { ?source aig:recordId ?recordId }
    OPTIONAL { ?source aig:recordField ?recordField }
  }
}
ORDER BY ?category ?source
LIMIT ${SOURCES_LIMIT}
`;
}

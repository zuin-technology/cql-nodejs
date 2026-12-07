/** Shared types for the parse tree, field lists and errors. */

/** A 1-based, inclusive span counted in code points. */
export interface Loc {
  start: number;
  end: number;
}

export type Value = string | number | boolean;

export type Op = '=' | ':' | '=~' | '>' | '>=' | '<' | '<=';

export interface CompareNode extends Loc {
  type: 'compare';
  field: string;
  op: Op;
  /** Strings are decoded per operator; see README "樹". */
  values: Value[];
  fieldLoc: Loc;
  opLoc: Loc;
  valueLocs: Loc[];
}

export interface ExistsNode extends Loc {
  type: 'exists';
  field: string;
  fieldLoc: Loc;
}

export interface NotNode extends Loc {
  type: 'not';
  item: Node;
}

export interface LogicNode extends Loc {
  type: 'and' | 'or';
  items: Node[];
}

export type Node = CompareNode | ExistsNode | NotNode | LogicNode;

export type FieldType = 'string' | 'number' | 'ip' | 'boolean' | 'time' | 'date';

/** Field name → type. Names are case-insensitive. */
export type Fields = Record<string, FieldType> | ReadonlyMap<string, FieldType>;

export interface CqlErrorJSON {
  code: string;
  start: number;
  end: number;
  message: string;
  suggestion?: string;
}

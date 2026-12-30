/** What the parser throws, with the span to underline; `runParse` turns it into a `QueryError`. */
export class ParseError extends Error {
  from: number;
  to: number;
  hint?: string;

  constructor(message: string, at: { from: number; to: number }, hint?: string) {
    super(message);
    this.name = 'ParseError';
    this.from = at.from;
    this.to = Math.max(at.to, at.from + 1);
    if (hint !== undefined) this.hint = hint;
  }
}

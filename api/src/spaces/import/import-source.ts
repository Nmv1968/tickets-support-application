import type { RowOf, TableName } from '../package/package-format';

/** The file of an attachment in a source. */
export interface SourceFile {
  bytes: number;
  /** Whether reading it to its end says if it is the one the source declares. Not a file next to a dump, of which nobody says anything but the size in its row. */
  checked: boolean;
  /** Its content. Fails with `PackageError`, at its end at the latest, when it is not the one the source declares. */
  read(): AsyncIterable<Buffer>;
}

/** What a source says of itself, before anybody reads its rows. */
export interface SourceFacts {
  kind: 'package' | 'v1';
  /** When it was made, if it says so. */
  madeAt: Date | null;
  /** The version of the application its data is of. */
  app: string;
  /** The space of a package. A backup of v1 is of an installation that had none. */
  space: { slug: string; name: string } | null;
  /** The highest number a case ever got in it. */
  lastTicketNumber: number;
  /** Whether its users come with their passwords: only those of an encrypted package may. */
  passwords: boolean;
}

/**
 * What an import reads, the same for a package of this version and for a backup of v1
 * (docs/multi-tenant.md 6.2): the rows of each table as package-format.ts has them, in the order of
 * `TABLES`, each one checked as it comes out, and the files of the attachments.
 */
export interface ImportSource {
  readonly facts: SourceFacts;
  /** The rows of `table`, from the first one, each time it is called. */
  rows<T extends TableName>(table: T): AsyncIterable<RowOf<T>>;
  /** The file of the attachment `storedName`, or null when the source does not have it. */
  file(storedName: string): Promise<SourceFile | null>;
  close(): Promise<void>;
}

import { HttpException } from '@nestjs/common';
import { PackageError } from './package-format';

/** What the system refused, for who can do something about it: these are of the server, and not of the file. */
const REFUSALS: Readonly<Record<string, string>> = {
  EACCES: 'El sistema no tiene permiso para leer ese archivo, o para escribir en esa carpeta. Revisa sus permisos en el servidor.',
  EPERM: 'El sistema no tiene permiso para leer ese archivo, o para escribir en esa carpeta. Revisa sus permisos en el servidor.',
  EROFS: 'En esa carpeta del servidor no se puede escribir: es de solo lectura.',
  ENOSPC: 'El disco del servidor se llenó. Libera espacio e inténtalo de nuevo.',
};

/**
 * What a person is told of an export or an import that failed in the background, where no filter answers for it:
 * the text of what they can do something about, and `otherwise` for anything else, which goes to the log.
 */
export function failureText(error: unknown, otherwise: string): string {
  if (isTold(error)) return (error as Error).message;
  return REFUSALS[(error as NodeJS.ErrnoException | undefined)?.code ?? ''] ?? otherwise;
}

/** Whether `error` was written for who asked, and has nothing for the log. */
export const isTold = (error: unknown): boolean => error instanceof PackageError || error instanceof HttpException;

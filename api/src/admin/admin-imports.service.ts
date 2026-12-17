import { BadRequestException, Injectable } from '@nestjs/common';
import { ImportFolder } from '../spaces/import/import-folder';
import { ImportUploads } from '../spaces/import/import-uploads';
import { SpaceImports } from '../spaces/import/space-imports';
import type { ImportJob } from '../spaces/import/space-imports';
import type { OpenImportDto } from './admin.dto';

/** Where the file of an import comes from: what the person uploaded, or the folder of the server. */
@Injectable()
export class AdminImportsService {
  constructor(
    private readonly imports: SpaceImports,
    private readonly uploads: ImportUploads,
    private readonly folder: ImportFolder,
  ) {}

  async open({ uploadId, file, passphrase }: OpenImportDto): Promise<ImportJob> {
    if (uploadId && !file) return this.uploads.use(uploadId, (upload) => this.imports.open({ ...upload, passphrase }));
    if (file && !uploadId) return this.imports.open({ kind: 'folder', name: file, path: await this.folder.resolve(file), passphrase });
    throw new BadRequestException('Di qué archivo se importa: uno que subiste, o uno de la carpeta de importación del servidor.');
  }
}

import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, Patch, Post } from '@nestjs/common';
import { CurrentUser, Member, Permission } from '../common/auth';
import type { AuthUser } from '../common/auth';
import { IdPipe } from '../common/id.pipe';
import { CompaniesService, CompanyInput } from './companies.service';
import type { CompanyDto } from './companies.service';

/** The client companies that report cases (`COMPANIES`). */
@Controller('companies')
export class CompaniesController {
  constructor(private readonly companies: CompaniesService) {}

  /** Every company, active first. The screens that register a case offer the active ones. */
  @Member()
  @Get()
  list(@CurrentUser() me: AuthUser): Promise<CompanyDto[]> {
    return this.companies.list(me);
  }

  @Permission('catalogos.editar')
  @Post()
  create(@Body() dto: CompanyInput): Promise<CompanyDto> {
    return this.companies.create(dto);
  }

  /** A new name also goes to the search key of the cases of the company, in the same transaction. */
  @Permission('catalogos.editar')
  @Patch(':id')
  update(@Param('id', IdPipe) id: number, @Body() dto: CompanyInput): Promise<CompanyDto> {
    return this.companies.update(id, dto);
  }

  /** Only a company without cases. */
  @Permission('catalogos.editar')
  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  remove(@Param('id', IdPipe) id: number): Promise<void> {
    return this.companies.remove(id);
  }
}

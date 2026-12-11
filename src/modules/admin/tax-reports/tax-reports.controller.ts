import { BadRequestException, Controller, Get, HttpCode, HttpStatus, Param, Query, Res, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Role } from '@prisma/client';
import type { Response } from 'express';
import { JwtAuthGuard } from '../../../common/guards/jwt-auth.guard';
import { RolesGuard } from '../../../common/guards/roles.guard';
import { AdminAccessGuard } from '../../../common/admin-access';
import { Roles } from '../../../common/decorators/roles.decorator';
import { TAX_REPORT_TYPES, TaxReportsService, TaxReportType } from './tax-reports.service';

@ApiTags('Admin - Tax reports')
@ApiBearerAuth()
@Controller('admin/tax-reports')
@UseGuards(JwtAuthGuard, RolesGuard, AdminAccessGuard)
@Roles(Role.ADMIN)
export class TaxReportsController {
  constructor(private readonly reports: TaxReportsService) {}

  @Get(':type')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Download a GST / accounts report (CSV, or the GSTR-1/3B Excel workbook) (date range in IST)' })
  async download(
    @Param('type') type: string,
    @Query('from') from: string | undefined,
    @Query('to') to: string | undefined,
    @Res() res: Response,
  ) {
    if (!(TAX_REPORT_TYPES as readonly string[]).includes(type)) {
      throw new BadRequestException('Unknown report');
    }
    const file = await this.reports.generate(type as TaxReportType, from, to);
    res.setHeader(
      'Content-Type',
      file.xlsx ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' : 'text/csv; charset=utf-8',
    );
    res.setHeader('Content-Disposition', `attachment; filename="${file.filename}"`);
    res.setHeader('X-Row-Count', String(file.rowCount));
    res.setHeader('Access-Control-Expose-Headers', 'Content-Disposition, X-Row-Count');
    res.send(file.xlsx ?? file.csv);
  }
}

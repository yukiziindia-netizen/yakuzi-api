import {
  IsOptional,
  IsString,
  IsEnum,
  IsInt,
  IsIn,
  Min,
  Max,
  IsUUID,
} from 'class-validator';
import { Type } from 'class-transformer';
import { ApiPropertyOptional } from '@nestjs/swagger';
import { OrderStatus, PaymentStatus } from '@prisma/client';

export class AdminQueryOrdersDto {
  @ApiPropertyOptional({
    enum: OrderStatus,
    example: 'PLACED',
    description: 'Filter by order status',
  })
  @IsOptional()
  @IsEnum(OrderStatus)
  status?: OrderStatus;

  @ApiPropertyOptional({
    enum: PaymentStatus,
    example: 'SUCCESS',
    description: 'Filter by payment status (SUCCESS = paid)',
  })
  @IsOptional()
  @IsEnum(PaymentStatus)
  paymentStatus?: PaymentStatus;

  @ApiPropertyOptional({
    example: 'order-123',
    description: 'Search term for orders',
  })
  @IsOptional()
  @IsString()
  search?: string;

  @ApiPropertyOptional({
    example: 'uuid-of-seller',
    description: 'Filter by seller profile ID',
  })
  @IsOptional()
  @IsUUID()
  sellerId?: string;

  @ApiPropertyOptional({
    example: 'uuid-of-buyer',
    description: 'Filter by buyer user ID',
  })
  @IsOptional()
  @IsUUID()
  buyerId?: string;

  @ApiPropertyOptional({
    example: '2025-01-01',
    description: 'Filter orders from this date (ISO)',
  })
  @IsOptional()
  @IsString()
  dateFrom?: string;

  @ApiPropertyOptional({
    example: '2025-12-31',
    description: 'Filter orders until this date (ISO)',
  })
  @IsOptional()
  @IsString()
  dateTo?: string;

  @ApiPropertyOptional({
    example: 'false',
    description:
      'Set to "true" to include orders from known internal test accounts (excluded by default).',
  })
  @IsOptional()
  @IsIn(['true', 'false'])
  includeTestOrders?: string;

  @ApiPropertyOptional({ example: 1, default: 1, description: 'Page number' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number = 1;

  @ApiPropertyOptional({
    example: 20,
    default: 20,
    description: 'Items per page (max 500)',
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(500)
  limit?: number = 20;
}

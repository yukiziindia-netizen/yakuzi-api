import { Module } from '@nestjs/common';
import { ProductsController } from './products.controller';
import { ProductsService } from './products.service';
import { InventoryService } from './services/inventory.service';
import { SearchIndexService } from './services/search-index.service';
import { AnalyticsService } from './services/analytics.service';
import { PreOrderRollCron } from './pre-order-roll.cron';
import { MailModule } from '../mail/mail.module';
import { SeoModule } from '../seo/seo.module';

@Module({
  imports: [MailModule, SeoModule],
  controllers: [ProductsController],
  providers: [
    ProductsService,
    InventoryService,
    SearchIndexService,
    AnalyticsService,
    PreOrderRollCron,
  ],
  exports: [ProductsService, InventoryService, AnalyticsService],
})
export class ProductsModule {}

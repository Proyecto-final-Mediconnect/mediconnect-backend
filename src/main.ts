// Debe ir primero: instrumenta los módulos antes de que se carguen (ver
// `instrument.ts`). Mover este import más abajo rompe la captura en silencio.
import './instrument';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module';
import { configureApp } from './app.setup';
import { startupSummary } from './config/startup-summary';

async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule);
  configureApp(app);
  // Los modos que, mal configurados, no dan error (ENG-230): quedan a la vista
  // en el log de Render de cada deploy.
  const logger = new Logger('Configuración');
  for (const linea of startupSummary()) logger.log(linea);
  await app.listen(process.env.PORT ?? 3000);
}
void bootstrap();

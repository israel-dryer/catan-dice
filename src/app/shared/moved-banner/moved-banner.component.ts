import {Component, inject, signal} from '@angular/core';
import {RouterLink} from '@angular/router';
import {IonButton, IonCard, IonCardContent, IonCardHeader, IonCardTitle} from '@ionic/angular/standalone';
import {AuthService} from '../auth.service';
import {SyncService} from '../sync.service';

const OLD_HOST = 'catandice.tallypad.net';
const NEW_URL = 'https://catan.izzybit.com';

/** Tells people on the old address that the app has moved. Renders nothing on any other host. */
@Component({
  selector: 'app-moved-banner',
  templateUrl: './moved-banner.component.html',
  styleUrls: ['./moved-banner.component.scss'],
  imports: [IonButton, IonCard, IonCardContent, IonCardHeader, IonCardTitle, RouterLink]
})
export class MovedBannerComponent {
  readonly authService = inject(AuthService);
  private readonly syncService = inject(SyncService);

  readonly newUrl = NEW_URL;
  readonly isOldHost = location.hostname === OLD_HOST;
  readonly isInstalled = matchMedia('(display-mode: standalone)').matches;
  readonly isLoginPage = location.pathname.startsWith('/login');
  readonly moving = signal(false);
  readonly failed = signal(false);

  async syncAndMove() {
    this.moving.set(true);
    this.failed.set(false);
    try {
      await this.syncService.syncToCloud();
      location.href = NEW_URL;
    } catch (err) {
      console.error('Failed to sync before moving:', err);
      this.failed.set(true);
    } finally {
      this.moving.set(false);
    }
  }
}

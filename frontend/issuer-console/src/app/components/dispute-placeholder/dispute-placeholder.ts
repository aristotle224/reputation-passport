import { Component, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { IssuerApiService } from '../../services/issuer-api';

/**
 * DisputePlaceholderComponent — dispute filing & resolution UI wired to
 * `dispute_attestation` and `resolve_dispute` on `attestation-registry`.
 */
@Component({
  selector: 'app-dispute-placeholder',
  standalone: true,
  imports: [CommonModule, FormsModule],
  templateUrl: './dispute-placeholder.html',
  styleUrl: './dispute-placeholder.css',
})
export class DisputePlaceholderComponent {
  action: 'dispute' | 'resolve' = 'dispute';
  subjectAddress = '';
  issuerAddress = '';
  nonce = 0;
  reasonHash = '';
  upholdAttestation = true;

  readonly loading = signal(false);
  readonly error = signal<string | null>(null);
  readonly unsignedXdr = signal<string | null>(null);

  constructor(private readonly api: IssuerApiService) {}

  async submit(): Promise<void> {
    this.loading.set(true);
    this.error.set(null);
    this.unsignedXdr.set(null);
    try {
      const res = await this.api.dispute({
        action: this.action,
        subjectAddress: this.subjectAddress.trim(),
        issuerAddress: this.issuerAddress.trim(),
        nonce: Number(this.nonce),
        reasonHash: this.reasonHash.trim() || undefined,
        upholdAttestation: this.upholdAttestation,
      });
      this.unsignedXdr.set(res.unsignedXdr ?? null);
    } catch (err) {
      this.error.set((err as Error).message);
    } finally {
      this.loading.set(false);
    }
  }
}

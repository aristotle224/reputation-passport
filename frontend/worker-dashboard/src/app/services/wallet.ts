/**
 * WalletService — manages wallet connection state for Freighter and Albedo.
 */

import { Injectable, signal } from '@angular/core';

export type WalletType = 'freighter' | 'albedo' | null;

export interface WalletState {
  connected: boolean;
  walletType: WalletType;
  address: string | null;
  error: string | null;
}

interface FreighterWindowApi {
  isConnected?: () => Promise<{ isConnected: boolean } | boolean>;
  requestAccess?: () => Promise<{ address?: string; error?: string } | string>;
  getAddress?: () => Promise<{ address?: string; error?: string }>;
  getPublicKey?: () => Promise<string>;
}

interface AlbedoWindowApi {
  publicKey?: (opts: { require_existing?: boolean }) => Promise<{ pubkey: string }>;
}

@Injectable({ providedIn: 'root' })
export class WalletService {
  /** Reactive wallet state — components subscribe via Angular signals. */
  readonly state = signal<WalletState>({
    connected: false,
    walletType: null,
    address: null,
    error: null,
  });

  /**
   * Connect using the Freighter browser extension.
   */
  async connectFreighter(): Promise<void> {
    this.state.set({ connected: false, walletType: 'freighter', address: null, error: null });
    try {
      const win = globalThis as unknown as { freighterApi?: FreighterWindowApi };
      const freighter = win.freighterApi;
      if (!freighter) {
        throw new Error('Freighter extension not detected in browser');
      }

      if (freighter.requestAccess) {
        const res = await freighter.requestAccess();
        if (typeof res === 'string' && res) {
          this.state.set({ connected: true, walletType: 'freighter', address: res, error: null });
          return;
        }
        if (typeof res === 'object' && res.address) {
          this.state.set({
            connected: true,
            walletType: 'freighter',
            address: res.address,
            error: null,
          });
          return;
        }
      }

      if (freighter.getAddress) {
        const res = await freighter.getAddress();
        if (res.address) {
          this.state.set({
            connected: true,
            walletType: 'freighter',
            address: res.address,
            error: null,
          });
          return;
        }
      }

      if (freighter.getPublicKey) {
        const address = await freighter.getPublicKey();
        this.state.set({ connected: true, walletType: 'freighter', address, error: null });
        return;
      }

      throw new Error('Unable to read public key from Freighter');
    } catch (err) {
      this.state.set({
        connected: false,
        walletType: null,
        address: null,
        error: `Freighter connection failed: ${(err as Error).message}`,
      });
    }
  }

  /**
   * Connect using Albedo.
   */
  async connectAlbedo(): Promise<void> {
    this.state.set({ connected: false, walletType: 'albedo', address: null, error: null });
    try {
      const win = globalThis as unknown as { albedo?: AlbedoWindowApi };
      if (!win.albedo?.publicKey) {
        throw new Error('Albedo library not loaded in browser');
      }
      const { pubkey } = await win.albedo.publicKey({ require_existing: false });
      this.state.set({ connected: true, walletType: 'albedo', address: pubkey, error: null });
    } catch (err) {
      this.state.set({
        connected: false,
        walletType: null,
        address: null,
        error: `Albedo connection failed: ${(err as Error).message}`,
      });
    }
  }

  disconnect(): void {
    this.state.set({ connected: false, walletType: null, address: null, error: null });
  }
}

"use client";

import { useCallback, useEffect, useReducer, useRef, useState } from 'react';
import type { BrowserMultiFormatReader, Result } from '@zxing/library';
import { loadZxing } from './zxing-loader';

/**
 * The camera decoder hook for the scanners (the barcode scanner and the tablet setup QR
 * scanner). It replaces `react-zxing`, which shipped its own older copy of
 * `@zxing/library` (audit 3 EH-7): one library version, loaded only when a scanner
 * mounts (`loadZxing`). Behaviour is react-zxing 2.1's: the video element gets the
 * stream for `constraints`, frames are decoded every 300 ms, a change of constraints
 * restarts the camera, and the torch turns on through the track and off by restarting it.
 * Every replaced stream (a switched camera, the torch turned off, a closed scanner) clears
 * the torch state, so the light control describes the camera that is open now.
 * A scanner closed before the library arrived never opens the camera; errors from a
 * start that was superseded are dropped.
 */

/** Names of `@zxing/library`'s `BarcodeFormat` (for example `EAN_13`). */
export type ScanFormatName = 'EAN_13' | 'EAN_8' | 'UPC_A' | 'UPC_E' | 'CODE_128' | 'QR_CODE';

export type ZxingOptions = {
  constraints: MediaStreamConstraints;
  /** Only these formats are decoded; every format when omitted. */
  formats?: readonly ScanFormatName[];
  onDecodeResult: (result: Result) => void;
  /** Camera start failed (or the library could not be loaded). */
  onError?: (error: unknown) => void;
};

const TIME_BETWEEN_DECODING_ATTEMPTS = 300;

/** The light control's state: whether the open camera has a torch (null until it plays) and whether it is lit. */
export type TorchState = { available: boolean | null; on: boolean };
export type TorchAction =
  | { type: 'started'; available: boolean }
  | { type: 'lit' }
  | { type: 'stream-replaced' };
export const TORCH_IDLE: TorchState = { available: null, on: false };

/** A new stream starts unlit; only a camera with a torch can be lit. */
export function torchReducer(state: TorchState, action: TorchAction): TorchState {
  switch (action.type) {
    case 'started':
      return { available: action.available, on: false };
    case 'lit':
      return state.available ? { ...state, on: true } : state;
    case 'stream-replaced':
      return state.available === null && !state.on ? state : TORCH_IDLE;
  }
}

export function useZxing({ constraints, formats, onDecodeResult, onError }: ZxingOptions) {
  const ref = useRef<HTMLVideoElement>(null);
  const resultRef = useRef(onDecodeResult);
  const errorRef = useRef(onError);
  useEffect(() => {
    resultRef.current = onDecodeResult;
    errorRef.current = onError;
  });
  // Compared by value, as react-zxing did: a new but equal object does not restart the camera.
  const constraintsKey = JSON.stringify(constraints);
  const formatsKey = formats?.join(',') ?? '';
  const [generation, setGeneration] = useState(0);
  const trackRef = useRef<MediaStreamTrack | null>(null);
  const [torch, dispatchTorch] = useReducer(torchReducer, TORCH_IDLE);
  const torchAvailable = torch.available;

  useEffect(() => {
    const video = ref.current;
    if (!video) return;
    let cancelled = false;
    let reader: BrowserMultiFormatReader | null = null;
    const wanted = JSON.parse(constraintsKey) as MediaStreamConstraints;
    void (async () => {
      try {
        const zxing = await loadZxing();
        if (cancelled) return;
        const hints = formatsKey
          ? new Map<import('@zxing/library').DecodeHintType, unknown>([[zxing.DecodeHintType.POSSIBLE_FORMATS, formatsKey.split(',').map((name) => zxing.BarcodeFormat[name as ScanFormatName])]])
          : undefined;
        reader = new zxing.BrowserMultiFormatReader(hints);
        reader.timeBetweenDecodingAttempts = TIME_BETWEEN_DECODING_ATTEMPTS;
        await reader.decodeFromConstraints(wanted, video, (result) => {
          if (result && !cancelled) resultRef.current(result);
        });
      } catch (error) {
        if (!cancelled) errorRef.current?.(error);
        return;
      }
      if (cancelled) {
        reader.reset();
        return;
      }
      const track = (video.srcObject as MediaStream | null)?.getVideoTracks?.()[0];
      if (!track) return;
      trackRef.current = track;
      dispatchTorch({ type: 'started', available: typeof track.getCapabilities === 'function' ? (track.getCapabilities() as { torch?: unknown }).torch !== undefined : false });
    })();
    return () => {
      cancelled = true;
      reader?.reset();
      // The stream is replaced (or closed): its torch goes with it.
      trackRef.current = null;
      dispatchTorch({ type: 'stream-replaced' });
    };
  }, [constraintsKey, formatsKey, generation]);

  const on = useCallback(async () => {
    const track = trackRef.current;
    if (!track || !torchAvailable) return;
    await track.applyConstraints({ advanced: [{ torch: true } as MediaTrackConstraintSet] });
    // A camera switched while the light was being turned on: the new stream is unlit.
    if (trackRef.current === track) dispatchTorch({ type: 'lit' });
  }, [torchAvailable]);

  // A track's torch cannot be turned off through constraints on every browser: restart the stream.
  const off = useCallback(async () => {
    if (!trackRef.current || !torchAvailable) return;
    trackRef.current = null;
    dispatchTorch({ type: 'stream-replaced' });
    setGeneration((value) => value + 1);
  }, [torchAvailable]);

  return { ref, torch: { isAvailable: torchAvailable, isOn: torch.on, on, off } };
}

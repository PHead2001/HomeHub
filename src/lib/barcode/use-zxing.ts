"use client";

import { useCallback, useEffect, useRef, useState } from 'react';
import type { BrowserMultiFormatReader, Result } from '@zxing/library';
import { loadZxing } from './zxing-loader';

/**
 * The camera decoder hook for the scanners (the barcode scanner and the tablet setup QR
 * scanner). It replaces `react-zxing`, which shipped its own older copy of
 * `@zxing/library` (audit 3 EH-7): one library version, loaded only when a scanner
 * mounts (`loadZxing`). Behaviour is react-zxing 2.1's: the video element gets the
 * stream for `constraints`, frames are decoded every 300 ms, a change of constraints
 * restarts the camera, and the torch turns on through the track and off by restarting it.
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
  const [torchAvailable, setTorchAvailable] = useState<boolean | null>(null);
  const [torchOn, setTorchOn] = useState(false);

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
      setTorchAvailable(typeof track.getCapabilities === 'function' ? (track.getCapabilities() as { torch?: unknown }).torch !== undefined : false);
    })();
    return () => {
      cancelled = true;
      reader?.reset();
    };
  }, [constraintsKey, formatsKey, generation]);

  const on = useCallback(async () => {
    const track = trackRef.current;
    if (!track || !torchAvailable) return;
    await track.applyConstraints({ advanced: [{ torch: true } as MediaTrackConstraintSet] });
    setTorchOn(true);
  }, [torchAvailable]);

  // A track's torch cannot be turned off through constraints on every browser: restart the stream.
  const off = useCallback(async () => {
    if (!trackRef.current || !torchAvailable) return;
    trackRef.current = null;
    setTorchAvailable(null);
    setTorchOn(false);
    setGeneration((value) => value + 1);
  }, [torchAvailable]);

  return { ref, torch: { isAvailable: torchAvailable, isOn: torchOn, on, off } };
}

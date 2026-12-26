import * as fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';

type Call = ((...args: unknown[]) => unknown) & { native?: Call };

/** The calls that read the disk. */
const READS = [
   'accessSync',
   'existsSync',
   'fstatSync',
   'lstatSync',
   'openSync',
   'readFileSync',
   'readSync',
   'readdirSync',
   'readlinkSync',
   'realpathSync',
   'statSync',
];

/** Run `act` with each call that reads the disk failing with an I/O error where `fails`
 * says so. It is told what the call was handed first: a path, or a descriptor. */
export function diskFails<T>(act: () => T, fails: (at: string) => boolean): T {
   const builtin = (fs as unknown as { default: Record<string, Call> }).default;
   const real = READS.map((name) => builtin[name]!);
   const planted =
      (call: Call): Call =>
      (...args) => {
         if (!fails(String(args[0]))) return call(...args);
         throw Object.assign(new Error('EIO: planted'), { code: 'EIO' });
      };
   READS.forEach((name, i) => {
      const { native } = real[i]!;
      builtin[name] = Object.assign(planted(real[i]!), native && { native: planted(native) });
   });
   syncBuiltinESMExports();
   try {
      return act();
   } finally {
      READS.forEach((name, i) => (builtin[name] = real[i]!));
      syncBuiltinESMExports();
   }
}

/** What `act` answers with each of its reads of the disk failing once, in turn. An answer
 * may be the error the failed read became. */
export function eachReadFails<T>(act: () => T): (T | Error)[] {
   let reads = 0;
   diskFails(act, () => ++reads === 0);
   return Array.from({ length: reads }, (_, i) => {
      let nth = 0;
      try {
         return diskFails(act, () => ++nth === i + 1);
      } catch (e) {
         return e as Error;
      }
   });
}

/** A CPU budget in cores with up to three decimals; a memory budget in MB below a GB and in GB from one up. The API carries milli-CPU and MB. */
export const cpuText = (milli: number): string => `${Math.round(milli) / 1000} CPU`;
export const memText = (mb: number): string => (mb >= 1024 ? `${Number((mb / 1024).toFixed(2))} GB` : `${Number(mb.toFixed(2))} MB`);

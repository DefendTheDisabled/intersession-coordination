/** The exact script used by T15's agent-shell and PTY probes; also tested outside the host. */
export const envProbeSource = (file: string) =>
  `import('node:fs').then(fs => fs.writeFileSync(${JSON.stringify(file)}, JSON.stringify({ host: process.env.ISC_HOST_PID ?? null })))`;

export const encodedEnvProbe = (file: string) =>
  `eval(Buffer.from('${Buffer.from(envProbeSource(file)).toString("base64")}','base64').toString())`;

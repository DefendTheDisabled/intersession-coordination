/** TEST ONLY: carry the root guard through Windows/Bash/Bun without transporting escaped path literals. */
export const bashQuote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

export function nativeEnvironmentProbe(executable: string, root: string, marker: string): string {
  const source = `const env={root:process.env.ISC_ROOT??null,host:process.env.ISC_HOST_PID??null,session:process.env.OPENCODE_SESSION_ID??null,legacy:process.env.ISC_SESSION??null};console.log(${JSON.stringify(marker + "ENV=")}+JSON.stringify(env));if(env.root!==${JSON.stringify(root)})throw Error('C13 refused a non-scratch ISC_ROOT')`;
  const encoded = `eval(Buffer.from(\`${Buffer.from(source).toString("base64")}\`,\`base64\`).toString())`;
  return `${bashQuote(executable.replaceAll("\\", "/"))} --no-env-file -e ${bashQuote(encoded)}`;
}

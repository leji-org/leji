// The public repositories listed on /adopters/ in every language. A row is added,
// corrected or removed by pull request: a name and the repository URL, nothing else.
export interface Adopter {
   /** The repository's own name, as its host shows it: "leji-org/leji". */
   name: string;
   /** The public repository that carries the leji.json, as an https URL. */
   repository: string;
}

export const adopters: Adopter[] = [{ name: 'leji-org/leji', repository: 'https://github.com/leji-org/leji' }];

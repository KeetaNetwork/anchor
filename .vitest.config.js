import { defineConfig } from 'vitest/config'
import UnpluginTypia from '@typia/unplugin/vite';

function isCI() {
	return(process.env.CI === 'true');
}

export default defineConfig({
	plugins: [
		UnpluginTypia()
	],
	test: {
		fsModuleCache: !isCI(),
		coverage: {
			/*
			 * "json-summary" and "json" feed the coverage comment on pull
			 * requests (see ".github/workflows/nodejs.yml")
			 */
			reporter: ['lcov', 'json-summary', 'json'],
			reportsDirectory: '.coverage',
			/*
			 * Only enforced in CI, which runs the whole suite: running a
			 * subset of the tests locally would always fall below them
			 */
			thresholds: isCI() ? {
				lines: 80,
				statements: 80,
				functions: 80
			} : undefined,
			include: [
				'src/**/*.ts',
				'src/**/*.js'
			],
			exclude: [
				/*
				 * This file only contains a single function that is used to
				 * assert a never type -- it can never realistically be
				 * tested since it prevents compilation
				 */
				'src/lib/utils/never.*',
				/*
				 * Exclude test files from coverage since they are not
				 * part of the source code
				 */
				'src/**/*.test.ts',
				/*
				 * Generated code (typia validators, ISO 20022 tables, address
				 * data) and the script that generates the KYC schema
				 */
				'src/**/*.generated.ts',
				'src/services/kyc/utils/generate-kyc-schema.ts'
			],
			enabled: true
		}
	}
})

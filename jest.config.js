/**
 * Jest configuration for SSHIFT project
 */
module.exports = {
  // Test environment
  testEnvironment: 'node',
  
  // Test match patterns
  testMatch: [
    '**/src/tests/**/*.test.js',
    '**/src/tests/**/*.spec.js'
  ],
  
  // Ignore patterns
  testPathIgnorePatterns: [
    '/node_modules/',
    '/src/tests/fixtures/',
    '/src/tests/helpers/',
    '/src/tests/phone/', // these start a phone: npm run test:all android
    '/src/tests/service/' // these start a container: npm run test:all service
  ],
  
  // Boot the test SSH fixture (docker/test-ssh) before any tests run.
  // Skips automatically if Docker is unavailable or SKIP_SSH_TESTS=true.
  globalSetup: '<rootDir>/src/tests/global-setup.js',
  globalTeardown: '<rootDir>/src/tests/global-teardown.js',

  // Setup files (run AFTER globalSetup so TEST_USER/TEST_PASS env vars
  // set by the fixture are visible here).
  setupFilesAfterEnv: ['<rootDir>/src/tests/setup.js'],
  
  // Coverage configuration
  collectCoverageFrom: [
    'src/**/*.js',
    '!src/server/index.js',
    '!**/node_modules/**',
    '!**/tests/**'
  ],
  
  // Coverage reporters
  coverageReporters: ['text', 'lcov', 'html'],
  
  // Coverage directory
  coverageDirectory: 'coverage',
  
  // Test timeout (30 seconds for integration tests)
  testTimeout: 30000,
  
  // Verbose output
  verbose: true,
  
  // Clear mocks between tests
  clearMocks: true,
  
  // Restore mocks after each test
  restoreMocks: true,
  
  // Force exit after tests complete
  forceExit: true,
  
  // Detect open handles
  detectOpenHandles: true,
  
  // Module paths
  moduleDirectories: ['node_modules', 'src'],
  
  // Global variables available in tests
  globals: {
    'SERVER_URL': 'http://localhost:8022'
  }
};
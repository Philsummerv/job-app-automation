# Indeed Job Scouter (WIP)

This is a local automation project currently in development. It uses Playwright to assist with the repetitive aspects of job hunting on Indeed, specifically targeting Chemistry roles across the United States.

The tool is designed with a human-in-the-loop approach. It handles site navigation and basic form-filling but relies on manual terminal inputs for unique employer questionnaires to ensure high data accuracy.

### Development Environment
The logic in this repository was built and refined using modern AI-assisted development tools:
* Editor: VS Code and Cursor for primary coding and file management.
* Assistant: Claude Code (CLI) for real-time debugging, selector repair, and script refactoring directly within the terminal.

### Current Capabilities
* Nationwide Search: Scans for roles across the entire United States by clearing default location filters.
* Form Assistance: Automatically fills common fields (ZIP code, current location, relocation status, salary expectations, prior employment, etc.) using the values you set in the Manual Config tab — no hardcoded personal data in the bot itself.
* Selector Resilience: Uses data-testid attributes to navigate the Indeed Mosaic framework, reducing failures caused by dynamic ID changes.
* Notion Integration: Logs successful applications to a private Notion database for long-term tracking.

### Current Status: Work in Progress (WIP)
* Semi-Automated: This is not a fully autonomous bot. It requires a developer at the terminal to handle unique employer questions.
* State Management: Addresses React re-renders on Indeed; current logic includes a loop-breaker to mitigate refresh cycles.
* Verification: Submission verification is reinforced by a manual prompt to ensure the Notion log accurately reflects completed applications.

### Setup and Usage
1. Install dependencies: npm install
2. Environment: Create a .env file with NOTION_KEY, NOTION_DATABASE_ID, and local Chrome User Data path.
3. Run: node scout.js
4. Interact: Follow terminal prompts to approve listings and handle specific questionnaire steps.
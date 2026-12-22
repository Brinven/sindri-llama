'use strict';
// Prints the arguments this process was started with, as JSON. Gate m4 starts
// it on a command line that is handed over untouched, to ask Windows itself
// how that line splits into arguments (3.5.4, review B8).
process.stdout.write(JSON.stringify(process.argv.slice(2)));

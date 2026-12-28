import journal from './meta/_journal.json';
import m0000 from './0000_init.sql';
import m0001 from './0001_agent_features.sql';
import m0002 from './0002_maintenance.sql';
import m0003 from './0003_bank_import.sql';
import m0004 from './0004_worthless_dreadnoughts.sql';
import m0005 from './0005_tan_pestilence.sql';

  export default {
    journal,
    migrations: {
      m0000,
m0001,
m0002,
m0003,
m0004,
m0005
    }
  }
  
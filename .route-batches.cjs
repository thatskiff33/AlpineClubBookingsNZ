const fs=require('fs'),{execFileSync:run}=require('child_process');
const files=run('rg',['-l','\\b(sendEmail|sendToAdmins|sendAdminAlertTo|sendUnmuteableAdminAlert|buildTokenLink|buildBookingCalendarLink|TokenLink)\\b','-g','*.{ts,tsx,mts,cts}','.']).toString().trim().split('\n').sort();
const path='tsconfig.route-check.json';
try {
  for(let idx=Number(process.argv[2]||0);idx<files.length;idx+=15){
    console.log('batch',idx,files[idx]);
    fs.writeFileSync(path,JSON.stringify({extends:'./tsconfig.test.json',compilerOptions:{skipLibCheck:true,incremental:false},include:[],files:files.slice(idx,idx+15)}));
    run('node',['--max-old-space-size=2600','-e',`
      const ts=require('typescript');
      const config=ts.getParsedCommandLineOfConfigFile('tsconfig.route-check.json',{incremental:false,tsBuildInfoFile:undefined},ts.sys);
      const program=ts.createProgram(config.fileNames,config.options);
      const diagnostics=[...config.errors,...program.getGlobalDiagnostics(),...program.getOptionsDiagnostics()];
      for(const file of config.fileNames){const source=program.getSourceFile(file);if(!source)throw Error(file);diagnostics.push(...program.getSyntacticDiagnostics(source),...program.getSemanticDiagnostics(source))}
      if(diagnostics.length){console.error(ts.formatDiagnostics(diagnostics,{getCanonicalFileName:name=>name,getCurrentDirectory:ts.sys.getCurrentDirectory,getNewLine:()=>"\\n"}));process.exit(1)}
      console.log(config.fileNames.length,'files, 0 errors');
    `],{stdio:'inherit'})
  }
  console.log(files.length,'files through final batch')
}finally{fs.unlinkSync(path);if(fs.existsSync('.route.tsbuildinfo'))fs.unlinkSync('.route.tsbuildinfo')}

from tempfile import TemporaryDirectory
import subprocess,os
java=os.getenv("JAVA_HOME","")+"/bin/java" if os.getenv("JAVA_HOME") else "java"
base_sha="5424840d4c31d3a96300917b6e38d9dabbd424a0"
head_sha="a26688e4db665762f028409504ff4a86f155bf11"
with TemporaryDirectory(prefix="719-fx-",dir=os.environ.get('TMPDIR')) as tmp:
    subprocess.run(['node','screenshots/issue-713/bundle.mjs',base_sha,head_sha,tmp],check=True)
    base='https://repo.maven.apache.org/maven2/org'
    for name in ['base','graphics','controls','media','web','swing','monocle']:
        url=(f'{base}/testfx/openjfx-monocle/17.0.10/openjfx-monocle-17.0.10.jar' if name=='monocle' else f'{base}/openjfx/javafx-{name}/21.0.9/javafx-{name}-21.0.9-mac-aarch64.jar')
        subprocess.run(['curl','-fsSL','--retry','2',url,'-o',f'{tmp}/{name}.jar'],check=True)
    opts=[java,'-Djava.awt.headless=true',f'-Djavafx.cachedir={tmp}','-Dglass.platform=Monocle','-Dmonocle.platform=Headless','-Dprism.order=sw','-Dheadless.geometry=1600x1200-32','-cp',tmp+'/*']

    subprocess.run(opts+['screenshots/issue-713/Capture.java',tmp,'screenshots/issue-713'],check=True,timeout=100)

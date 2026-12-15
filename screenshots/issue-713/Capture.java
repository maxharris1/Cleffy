import javafx.application.Platform;
import javafx.scene.web.WebView;
import javafx.scene.Scene;
import javafx.scene.Group;
import java.io.File;
import javafx.embed.swing.SwingFXUtils;
import javax.imageio.ImageIO;
import java.util.concurrent.FutureTask;
import java.util.concurrent.Callable;

class Capture {
    static WebView view;
    static Scene scene;
    static javafx.stage.Stage stage;
    static File out;
    static <T> T fx(Callable<T> c) throws Exception {
        var task=new FutureTask<>(c);
        Platform.runLater(task);
        return task.get();
    }
    static Object js(String s) throws Exception { return fx(()->view.getEngine().executeScript(s)); }
    static void capture(String name) throws Exception {
        var file=new File(out,name+".png");
        file.getParentFile().mkdirs();
        ImageIO.write(fx(()->SwingFXUtils.fromFXImage(view.snapshot(null,null),null)),"png",file);
    }
    static void load(int width,String url) throws Exception {
        int height=width==390?844:1024;
        fx(()->{
            view = new WebView();
            view.setPrefSize(width,height);
            view.resize(width,height);
            scene=new Scene(new Group(view),width,height);
            if(stage==null) stage=new javafx.stage.Stage(javafx.stage.StageStyle.UNDECORATED);
            stage.setScene(scene);stage.sizeToScene();stage.show();
            view.getEngine().load(url);
            return null;
        });
    }
    static void waitFor(String expr) throws Exception {
        for(int i=0;i<60;i++){
            if(Boolean.TRUE.equals(js("Boolean("+expr+")"))) return;
            Thread.sleep(100);
        }
        throw new AssertionError(expr+" "+js("JSON.stringify([document.body.innerText,window.errors])"));
    }
    static void settle(String button) throws Exception {
        waitFor("window.btn && btn('"+button+"') && document.fonts.status==='loaded'");
        Thread.sleep(550);
        waitFor("(()=>{for(let e=btn('"+button+"');e;e=e.parentElement) if(getComputedStyle(e).opacity!=='1')return false;return true;})()");
        if(!Boolean.TRUE.equals(js("errors.length===0"))) throw new AssertionError(js("JSON.stringify(errors)"));
    }
    static void run(String root,String rev,int width,boolean eligible,boolean rows) throws Exception {
        String account=eligible?"eligible":"ineligible";
        String entry=rows?"notice":"empty";
        String file=rev+"/"+account+"-";
        String suffix="-"+width;
        String page=new File(root,rev+".html").toURI()+"?eligible="+eligible+"&rows="+rows;
        load(width,page);
        boolean offered=rev.equals("after") && eligible;
        String open=offered?"Try Teacher free for 14 days":"See plans";
        settle(open);
        waitFor("innerWidth==="+width+" && document.body.scrollWidth<=innerWidth && Boolean(btn('Not now'))==="+(offered&&rows));
        capture(file+entry+suffix);
        if(rows&&!offered)return;
        js("btn('"+open+"').click()");
        String action=eligible?"Start 14-day free trial":"Choose Teacher";
        settle(action);
        js("window.action=btn('"+action+"');window.panel=action.closest('[role=dialog]');window.card=action.closest('section');");
        String visible="(()=>{let b=action.getBoundingClientRect(),p=panel.getBoundingClientRect();return b.top>=Math.max(0,p.top)&&b.bottom<=Math.min(innerHeight,p.bottom)&&b.left>=0&&b.right<=innerWidth&&b.height>0})()";
        if(offered){
            waitFor(visible);
            Thread.sleep(330);
            waitFor(visible);
            System.out.println(width+" "+entry+" -> "+action+" fully visible on open");
            if(!rows)capture(file+"opening"+suffix);
            if(rows) {
                js("panel.querySelector('button[aria-label=Close]').click()");
                settle("Not now");
                js("btn('Not now').click()");
                waitFor("!btn('Not now') && !document.querySelector('[role=status]') && document.body.innerText.includes('Ada Lovelace')");
                System.out.println(width+" notice dismissed, student still visible");
                return;
            }
        }
        for(String interval:new String[]{"Monthly","Annual"}){
            js("btn('"+interval+"').click()");
            waitFor("btn('"+interval+"').getAttribute('aria-pressed')==='true'");
            settle(action);
            js("window.action=btn('"+action+"');window.card=action.closest('section');");
            waitFor("card.textContent.includes('"+(interval.equals("Monthly")?"$19":"$190")+"') && card.textContent.includes('14 days free')==="+eligible);
            if(width==390)js("card.scrollIntoView({block:'center',behavior:'instant'})");
            Thread.sleep(160);
            waitFor(visible);
            capture(file+interval.toLowerCase()+suffix);
        }
    }
    public static void main(String[] args) throws Exception {
        Platform.startup(()->{});
        try {
            out=new File(args[1]);
            for(String rev:new String[]{"before","after"})
                for(int width:new int[]{1280,390})
                    for(boolean eligible:new boolean[]{true,false})
                        for(boolean rows:new boolean[]{true,false})
                            run(args[0],rev,width,eligible,rows);
            System.out.println("32 comparison screenshots and 2 unadjusted opening views");
        }catch(Throwable t){t.printStackTrace(); System.exit(1);}
        System.exit(0);
    }
}

// macOS only. WebKit services belong to launchd, so parent PID alone
// misses them. Include the launch's responsible PID as well as its children.
#include <libproc.h>
#include <mach/mach_time.h>
#include <sys/resource.h>
#include <stdio.h>
#include <stdlib.h>
#include <unistd.h>
extern pid_t responsibility_get_pid_responsible_for_pid(pid_t);
int main(int argc, char **argv) {
    if (argc != 2) return 2;
    pid_t root = atoi(argv[1]);
    if (root < 2) return 2;
    mach_timebase_info_data_t tb;
    mach_timebase_info(&tb);
    pid_t pids[32768];
    int count = proc_listallpids(pids, sizeof pids);
    for (int i=0; i<count; ++i) {
        pid_t pid = pids[i];
        struct proc_bsdinfo info = {0};
        if (proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, sizeof info) <= 0 || info.pbi_uid != getuid()) continue;
        pid_t owner = responsibility_get_pid_responsible_for_pid(pid);
        if (pid != root && owner != root && info.pbi_ppid != (unsigned)root) continue;
        struct rusage_info_v2 stats = {0};
        if (proc_pid_rusage(pid, RUSAGE_INFO_V2, (rusage_info_t *)&stats)) return 3;
        double cpu = (stats.ri_user_time + stats.ri_system_time) * (double)tb.numer/tb.denom/1e6;
        printf("%d\t%d\t%llu\t%.3f\t%s\n",pid,owner,stats.ri_phys_footprint,cpu,info.pbi_name);
    }
    return 0;
}

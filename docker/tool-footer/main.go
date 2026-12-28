// The tool image supplies this static binary. The step supplies only the arguments.
package main

import (
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"syscall"
	"unsafe"
)

type flags struct {
	text   string
	values string
	short  string
	create bool
}

// Value flags for the supported commands in gh 2.85.0 and glab 1.105.0.
// Knowing which flags take values keeps those values out of the option scan.
var commands = map[string]flags{
	"gh issue create":   {"body", "title body-file assignee label project milestone recover template", "t b F a l p m T", true},
	"gh pr create":      {"body", "title body-file base head reviewer assignee label project milestone recover template", "t b F B H r a l p m T", true},
	"gh issue comment":  {"body", "body-file", "b F", false},
	"gh pr comment":     {"body", "body-file", "b F", false},
	"gh pr review":      {"body", "body-file", "b F", false},
	"glab issue create": {"description", "assignee due-date epic label link-type linked-issues linked-mr milestone template time-estimate time-spent title weight", "a d l m e s t w", true},
	"glab mr create":    {"description", "assignee head label milestone related-issue reviewer source-branch target-branch target-project template title", "a d H l m i s b t", true},
	"glab issue note":   {"message", "", "m", false},
	"glab mr note":      {"message", "resolve unresolve file line old-line reply", "m", false},
}

type input struct {
	from, to int
	prefix   string
	group    string
	value    string
	file     bool
}

func has(words, word string) bool {
	return word != "" && strings.Contains(" "+words+" ", " "+word+" ")
}

// Cobra allows a repository flag before or between command words.
func commandWord(args []string, i int) int {
	for i < len(args) {
		switch {
		case args[i] == "-R" || args[i] == "--repo":
			i += 2
		case strings.HasPrefix(args[i], "-R") || strings.HasPrefix(args[i], "--repo="):
			i++
		default:
			return i
		}
	}
	return len(args)
}

func body(tool string, args []string) (input, bool, bool, bool) {
	group := commandWord(args, 0)
	if group >= len(args) {
		return input{}, false, false, false
	}
	command := commandWord(args, group+1)
	if command >= len(args) {
		return input{}, false, false, false
	}
	verb := args[command]
	if verb == "new" {
		verb = "create"
	}
	key := tool + " " + args[group] + " " + verb
	f, found := commands[key]
	if !found {
		return input{}, false, false, false
	}
	scope := "RUNVO_TOOL_FOOTER_COMMENTS"
	if f.create {
		scope = "RUNVO_TOOL_FOOTER_DESCRIPTIONS"
	}
	if os.Getenv(scope) != "1" {
		return input{}, false, false, false
	}
	shortText := map[string]string{"body": "b", "description": "d", "message": "m"}[f.text]
	var text, file input
	edit := false
	mrSubcommand := key == "glab mr note"
	for i := command + 1; i < len(args); i++ {
		arg := args[i]
		if arg == "--" {
			break
		}
		start := i
		name, value, attached := strings.Cut(arg, "=")
		prefix := name + "="
		group := ""
		takesValue := false
		if strings.HasPrefix(arg, "--") {
			flag := name[2:]
			if has("help delete-last dry-run edit-last", flag) {
				enabled, _ := strconv.ParseBool(value)
				if flag == "edit-last" {
					edit = !attached || enabled
				} else if !attached || enabled {
					return input{}, false, false, false
				}
			}
			takesValue = flag == f.text || has(f.values+" repo", flag)
		} else if strings.HasPrefix(arg, "-") && arg != "-" {
			// A value shorthand consumes the rest of its group, including a leading dash.
			for j := 1; j < len(arg); j++ {
				short := string(arg[j])
				if short == "h" {
					return input{}, false, false, false
				}
				if !has(f.short+" R", short) {
					if j+1 < len(arg) && arg[j+1] == '=' {
						break
					}
					continue
				}
				name, prefix = "-"+short, arg[:j+1]+"="
				if j > 1 {
					group = arg[:j]
				}
				value, attached = strings.CutPrefix(arg[j+1:], "=")
				attached = attached || value != ""
				takesValue = true
				break
			}
		} else if mrSubcommand {
			if has("list delete resolve reopen", arg) {
				return input{}, false, false, false
			}
			edit = arg == "update"
			mrSubcommand = false
		}
		if !takesValue {
			continue
		}
		if !attached {
			i++
			if i >= len(args) {
				return input{}, false, false, false
			}
			prefix, value = "", args[i]
		}
		switch name {
		case "--" + f.text, "-" + shortText:
			text = input{start, i, prefix, group, value, false}
		case "--body-file", "-F":
			file = input{start, i, prefix, group, value, true}
		}
	}
	if file.file && file.value != "" {
		return file, edit, false, true
	}
	return text, edit, key == "glab mr create", text.from > command && (f.text != "description" || text.value != "-")
}

func addFooter(text, line string, edit bool) string {
	for {
		trimmed := strings.TrimRight(text, "\r\n")
		start := strings.LastIndexByte(trimmed, '\n') + 1
		last := trimmed[start:]
		if !edit && last == line {
			return text
		}
		// Only an exact footer in its own paragraph can be replaced on edit.
		separate := start == 0 || (start > 1 && strings.HasSuffix(strings.TrimSuffix(trimmed[:start-1], "\r"), "\n"))
		if !edit || !separate || last != line {
			break
		}
		text = trimmed[:start]
	}
	if text == "" {
		return line
	}
	if strings.HasSuffix(text, "\n\n") || strings.HasSuffix(text, "\r\n\r\n") {
		return text + line
	}
	if strings.HasSuffix(text, "\n") {
		return text + "\n" + line
	}
	return text + "\n\n" + line
}

// A memory-only Linux file lets the real CLI read large bodies while keeping stdin and the PID.
func bodyFile(text string) *os.File {
	var memfd uintptr
	switch runtime.GOARCH {
	case "amd64":
		memfd = 319
	case "arm64":
		memfd = 279
	default:
		fail("This architecture cannot pass a footer body file.")
	}
	name := [1]byte{0}
	fd, _, errno := syscall.Syscall(memfd, uintptr(unsafe.Pointer(&name[0])), 0, 0)
	runtime.KeepAlive(&name)
	if errno != 0 {
		fail("Could not prepare the footer body file.")
	}
	file := os.NewFile(fd, "footer")
	if _, err := file.WriteString(text); err != nil {
		fail("Could not prepare the footer body file.")
	}
	if _, err := file.Seek(0, io.SeekStart); err != nil {
		fail("Could not prepare the footer body file.")
	}
	return file
}

func fail(message string) {
	fmt.Fprintln(os.Stderr, message)
	os.Exit(1)
}

func main() {
	self, err := os.Executable()
	if err != nil {
		fail("Could not find the tool executable.")
	}
	tool := filepath.Base(self)
	real := filepath.Join(filepath.Dir(self), "..", tool)
	args := os.Args
	args[0] = real
	line := os.Getenv("RUNVO_TOOL_FOOTER")
	if selected, edit, mrCreate, ok := body(tool, args[1:]); ok && line != "" {
		at := selected.to + 1
		text := selected.value
		if selected.file {
			var bytes []byte
			if text == "-" {
				bytes, err = io.ReadAll(os.Stdin)
				if err != nil {
					fail("Could not read the footer body from standard input.")
				}
			} else {
				bytes, err = os.ReadFile(text)
			}
			if err != nil {
				// Keep the CLI's normal diagnostic for a missing or unreadable file.
				syscall.Exec(real, args, os.Environ())
				fail("Could not start the tool.")
			}
			text = string(bytes)
		}
		if strings.TrimSpace(text) == "" {
			if !selected.file || selected.value != "-" {
				syscall.Exec(real, args, os.Environ())
				fail("Could not start the tool.")
			}
		} else {
			text = addFooter(text, line, edit)
		}
		if mrCreate {
			os.Setenv("RUNVO_GLAB_RELATED_FOOTER", line)
		}
		env := os.Environ()
		if selected.file {
			file := bodyFile(text)
			defer file.Close()
			text = fmt.Sprintf("/proc/self/fd/%d", file.Fd())
		}
		args[at] = selected.prefix + text
		if err := syscall.Exec(real, args, env); err == syscall.E2BIG && !selected.file {
			if tool == "glab" {
				// The pinned CLI restores the one oversized argument in memory before parsing.
				file := bodyFile(args[at])
				defer file.Close()
				args[at] = ""
				os.Setenv("RUNVO_GLAB_BODY_ARG", fmt.Sprintf("%d:%d", at, file.Fd()))
				syscall.Exec(real, args, os.Environ())
			} else {
				file := bodyFile(text)
				defer file.Close()
				forward := append([]string{}, args[:selected.from+1]...)
				if selected.group != "" {
					forward = append(forward, selected.group)
				}
				forward = append(forward, fmt.Sprintf("--body-file=/proc/self/fd/%d", file.Fd()))
				syscall.Exec(real, append(forward, args[at+1:]...), env)
			}
		}
		fail("Could not start the tool with the footer.")
	}
	syscall.Exec(real, args, os.Environ())
	fail("Could not start the tool.")
}
